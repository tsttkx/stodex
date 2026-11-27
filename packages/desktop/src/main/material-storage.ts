import path from "node:path"
import { homedir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { materialsPointer, personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { FlockAsync } from "@stodex-ai/core/util/flock-async"

const areas = ["library", "workbench"] as const
const marker = ".stodex-materials"
export type MaterialsMove = { source: string; target: string; id: string }
export const localData = () => path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "stodex")
const requestPath = (data: string) => path.join(data, "pending-materials-move.json")
export const cancelMaterialsMove = (data: string) => rm(requestPath(data), { force: true })
export async function pendingMaterialsMove(data: string): Promise<MaterialsMove | undefined> {
  if (!await inspect(requestPath(data))) return
  return JSON.parse(await readFile(requestPath(data), "utf8"))
}
export async function scheduleMaterialsMove(data: string, parent: string) {
  const move = await planMaterialsMove(data, parent)
  const temporary = requestPath(data) + "." + move.id
  await writeFile(temporary, JSON.stringify(move), { flag: "wx", mode: 0o600 })
  try {
    await link(temporary, requestPath(data))
  } finally {
    await unlink(temporary)
  }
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
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unsupported file in personal materials: " + file)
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

/** Runs before the owned sidecar starts. The persisted move also journals the two directory swaps. */
export async function moveMaterials(data: string, move: MaterialsMove) {
  return FlockAsync.withLock("personal-materials-migration", () => relocate(data, move), { dir: path.join(data, "locks") })
}

async function relocate(data: string, move: MaterialsMove) {
  if (!/^[a-f\d-]{36}$/.test(move.id) || !path.isAbsolute(move.target) || !path.isAbsolute(move.source) ||
    path.basename(move.target) !== "Stodex Materials") throw new Error("Invalid materials migration.")
  const current = await realpath(personalMaterialsRoot(data))
  if (path.relative(await realpath(path.dirname(move.target)), path.dirname(move.target)) ||
      path.relative(await realpath(move.source), move.source) || (await inspect(move.target))?.isSymbolicLink())
    throw new Error("The chosen folder has changed since the migration was scheduled.")
  validateDestination(move.target, [await realpath(data), move.source])
  const committed = !path.relative(current, move.target)
  if (!committed && path.relative(current, move.source)) throw new Error("The active storage location changed.")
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
      const temporary = path.join(data, materialsPointer + "." + move.id)
      await writeFile(temporary, JSON.stringify({ directory: move.target, id: move.id }), { mode: 0o600 })
      await rename(temporary, path.join(data, materialsPointer))
    } catch (error) {
      for (const area of areas) {
        const from = path.join(move.source, area)
        const retired = backup(move, area)
        if (!await inspect(retired)) continue
        if (await forwardingLink(from, path.join(move.target, area))) await unlink(from)
        if (!await inspect(from)) await rename(retired, from)
      }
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
