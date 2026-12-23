import path from "node:path"
import { homedir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { materialsPointer, personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { FlockAsync } from "@stodex-ai/core/util/flock-async"

const areas = ["library", "workbench"] as const
const marker = ".stodex-materials"
export type MaterialsMove = { source: string; target: string; id: string }
export const localData = () => path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "stodex")
export const backupRequestPath = (data: string) => path.join(data, "pending-material-backup.json")
export function withMaterialsLock<T>(data: string, task: () => Promise<T>) {
  return FlockAsync.withLock("personal-materials-migration", task, { dir: path.join(data, "locks") })
}

const requestPath = (data: string) => path.join(data, "pending-materials-move.json")
export const cancelMaterialsMove = (data: string) => withMaterialsLock(data, async () => {
  const move = await pendingMaterialsMove(data)
  if (!move) return
  if (!path.relative(await realpath(personalMaterialsRoot(data)), move.source)) await restoreDetached(move)
  await unlink(requestPath(data))
})
export async function pendingMaterialsMove(data: string): Promise<MaterialsMove | undefined> {
  const info = await inspect(requestPath(data))
  if (!info) return
  if (!info.isFile() || info.isSymbolicLink() || info.size > 256_000) throw new Error("Invalid materials migration file.")
  const move: unknown = JSON.parse(await readFile(requestPath(data), "utf8"))
  validateMove(move)
  return move
}
export async function scheduleMaterialsMove(data: string, parent: string) {
  await withMaterialsLock(data, async () => {
    if (await inspect(backupRequestPath(data))) throw new Error("请先完成或取消资料备份或恢复")
    const move = await planMaterialsMove(data, parent)
    const temporary = requestPath(data) + "." + move.id
    await writeFile(temporary, JSON.stringify(move), { flag: "wx", mode: 0o600, flush: true })
    try {
      await link(temporary, requestPath(data))
    } finally {
      await unlink(temporary)
    }
  })
}
const inspect = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error
  return undefined
})

export async function planMaterialsMove(data: string, parent: string): Promise<MaterialsMove> {
  const source = await realpath(personalMaterialsRoot(data))
  const target = path.join(await realpath(parent), "Stodex Materials")
  if (await inspect(target)) throw new Error("The destination already contains a Stodex Materials folder.")
  validateDestination(target, [await realpath(data), source])
  return { source, target, id: randomUUID() }
}

function validateDestination(target: string, roots: string[]) {
  if (roots.some(root => {
    const relative = path.relative(root, target)
    return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  })) throw new Error("Choose a folder outside the current Stodex data folder.")
}

async function inventory(root: string) {
  const files: string[] = []
  async function visit(relative: string) {
    const file = path.join(root, relative)
    const info = await lstat(file)
    if (info.isDirectory() && !info.isSymbolicLink()) {
      files.push(JSON.stringify([relative, "directory"]))
      for (const child of await readdir(file)) await visit(path.join(relative, child))
      return
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Unsupported file in personal materials: " + file)
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    files.push(JSON.stringify([relative, info.size, hash.digest("hex")]))
  }
  await visit("")
  return files.sort().join("\n")
}

const backup = (move: MaterialsMove, area: string) => path.join(move.source, `.${area}-${move.id}`)
const forwardingLink = async (file: string, target: string) =>
  (await inspect(file))?.isSymbolicLink() && path.relative(await realpath(file), target) === ""

function validateMove(move: unknown): asserts move is MaterialsMove {
  if (!move || typeof move !== "object" ||
    !("id" in move) || typeof move.id !== "string" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(move.id) ||
    !("target" in move) || typeof move.target !== "string" || !path.isAbsolute(move.target) ||
    !("source" in move) || typeof move.source !== "string" || !path.isAbsolute(move.source) ||
    path.basename(move.target) !== "Stodex Materials" || path.normalize(move.target) !== move.target ||
    path.normalize(move.source) !== move.source) throw new Error("Invalid materials migration.")
}

// A crash can leave a detached original and a junction to a drive that is now
// offline. Check the link itself, without following it or opening its target.
async function restoreDetached(move: MaterialsMove) {
  for (const area of areas) {
    const original = backup(move, area)
    const saved = await inspect(original)
    if (!saved) continue
    if (!saved.isDirectory() || saved.isSymbolicLink()) throw new Error("资料原目录异常，已停止迁移")
    const from = path.join(move.source, area)
    const current = await inspect(from)
    if (current) {
      if (!current.isSymbolicLink()) throw new Error("原位置已有其他资料，已保留两份内容并停止迁移")
      const destination = path.resolve(move.source, await readlink(from))
      if (path.relative(path.toNamespacedPath(destination), path.toNamespacedPath(path.join(move.target, area))))
        throw new Error("资料链接已变更，已停止迁移")
      await unlink(from)
    }
    await rename(original, from)
  }
}

export async function materialMoveAtStartup(data: string) {
  if (!await inspect(requestPath(data))) return
  return withMaterialsLock(data, async () => {
    const move = await pendingMaterialsMove(data)
    if (!move) return
    if (await inspect(backupRequestPath(data))) throw new Error("资料备份和迁移不能同时执行")
    try {
      await relocate(data, move)
    } catch (error) {
      // Only let the server open a known-good location. Keep the request for retry.
      const active = await realpath(personalMaterialsRoot(data))
      if (path.relative(active, move.source) && path.relative(active, move.target)) throw error
      if (!path.relative(active, move.source)) await restoreDetached(move)
      return { error: error instanceof Error ? error.message : String(error) }
    }
    await unlink(requestPath(data))
    return { error: undefined }
  })
}

/** Runs before the owned sidecar starts. The persisted move also journals the two directory swaps. */
export async function moveMaterials(data: string, move: MaterialsMove) {
  return withMaterialsLock(data, () => relocate(data, move))
}

async function relocate(data: string, move: MaterialsMove) {
  validateMove(move)
  const current = await realpath(personalMaterialsRoot(data))
  const committed = !path.relative(current, move.target)
  if (!committed && path.relative(current, move.source)) throw new Error("The active storage location changed.")
  if (!committed) await restoreDetached(move)
  if (path.relative(await realpath(path.dirname(move.target)), path.dirname(move.target)) ||
      path.relative(await realpath(move.source), move.source) || (await inspect(move.target))?.isSymbolicLink())
    throw new Error("The chosen folder has changed since the migration was scheduled.")
  validateDestination(move.target, [await realpath(data), move.source])
  if (!committed) {
    if (!await inspect(move.target)) {
      const staging = await mkdtemp(path.join(path.dirname(move.target), ".stodex-moving-"))
      try {
        for (const area of areas) {
          const from = path.join(move.source, area)
          await mkdir(from, { recursive: true })
          const before = await inventory(from)
          const to = path.join(staging, area)
          await cp(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false })
          if (await inventory(to) !== before) throw new Error("The copy failed verification: " + area)
        }
        await writeFile(path.join(staging, marker), move.id, { flag: "wx" })
        if (await inspect(move.target)) throw new Error("The destination is already in use.")
        await rename(staging, move.target)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    }
    if (await readFile(path.join(move.target, marker), "utf8") !== move.id) throw new Error("Destination belongs to another migration.")
    try {
      for (const area of areas) {
        const from = path.join(move.source, area)
        const to = path.join(move.target, area)
        const retired = backup(move, area)
        if (!await inspect(retired)) await rename(from, retired)
        if (!await inspect(from)) await symlink(to, from, process.platform === "win32" ? "junction" : "dir")
        if (!await forwardingLink(from, to) || await inventory(retired) !== await inventory(to))
          throw new Error("Materials changed during migration: " + area)
      }
      const temporary = path.join(data, materialsPointer + "." + randomUUID())
      await writeFile(temporary, JSON.stringify({ directory: move.target, id: move.id }), { flag: "wx", mode: 0o600, flush: true })
      await rename(temporary, path.join(data, materialsPointer))
    } catch (error) {
      await restoreDetached(move)
      throw error
    }
  }
  // Delete only the detached original whose contents still match the verified destination.
  for (const area of areas) {
    const retired = backup(move, area)
    if (!await inspect(retired)) continue
    if (!await forwardingLink(path.join(move.source, area), path.join(move.target, area)))
      throw new Error("Original storage no longer points to the destination.")
    if (await inventory(retired) !== await inventory(path.join(move.target, area)))
      throw new Error("Kept an independently modified copy at " + retired)
    await rm(retired, { recursive: true })
  }
}
