import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"

const areas = ["library", "workbench"] as const
type Request = { action: "backup" | "restore"; path: string; id: string }
type Manifest = { version: 1; created: string; files: { path: string; bytes: number; sha256: string }[] }
const requestFile = (data: string) => path.join(data, "pending-material-backup.json")
const exists = async (file: string) => !!await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
export async function pendingMaterialBackup(data: string): Promise<Request | undefined> {
  if (!await exists(requestFile(data))) return
  const value: unknown = JSON.parse(await readFile(requestFile(data), "utf8"))
  if (!value || typeof value !== "object" || !("action" in value) || !["backup", "restore"].includes(String(value.action)) ||
    !("path" in value) || typeof value.path !== "string" || !path.isAbsolute(value.path) ||
    !("id" in value) || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)) throw new Error("Invalid backup request")
  return value as Request
}
export async function cancelMaterialBackup(data: string) {
  if (await exists(requestFile(data))) await unlink(requestFile(data))
}

/** A failed restore rolls back before the backend can open partially restored data. */
export async function materialBackupAtStartup(data: string) {
  const request = await pendingMaterialBackup(data)
  if (!request) return
  const source = await realpath(personalMaterialsRoot(data))
  const rollback = path.join(data, `material-restore-rollback-${request.id}.json`)
  const recover = async (message: string) => {
    if (request.action === "restore") {
      // Keep a durable marker until both areas are back. A crash during rollback
      // must not resume the original restore on the next start.
      await writeFile(rollback, JSON.stringify({ message }))
      for (const area of areas) {
        const previous = path.join(source, `.${area}-before-restore-${request.id}`)
        if (!await exists(previous)) continue
        const target = path.join(source, area)
        if ((await lstat(previous)).isSymbolicLink()) throw new Error("原资料位置发生变化，已停止恢复")
        if (await exists(target)) {
          const rejected = path.join(source, `.${area}-failed-restore-${request.id}`)
          if (await exists(rejected)) throw new Error("恢复回退位置已存在，原资料已保留")
          await rename(target, rejected)
        }
        await rename(previous, target)
      }
    }
    await writeFile(path.join(data, "material-backup-result.json"), JSON.stringify({ message: `${request.action === "restore" ? "恢复失败，已退回原资料" : "备份失败，原资料保持不变"}：${message}` }))
    await cancelMaterialBackup(data)
    if (await exists(rollback)) await unlink(rollback)
  }
  if (await exists(rollback)) {
    const result = JSON.parse(await readFile(rollback, "utf8")) as { message: string }
    return recover(result.message)
  }
  try { return await performMaterialBackup(data) }
  catch (error) { return recover(error instanceof Error ? error.message : String(error)) }
}
export async function scheduleMaterialBackup(data: string, action: Request["action"], selected: string) {
  const source = await realpath(personalMaterialsRoot(data))
  const chosen = await realpath(selected)
  for (const root of [await realpath(data), source]) {
    const relative = path.relative(root, chosen)
    if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) throw new Error("请选择 Stodex 数据目录之外的位置")
  }
  if (action === "restore") await readManifest(chosen)
  const id = randomUUID()
  const target = action === "backup" ? path.join(chosen, `Stodex-backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${id.slice(0, 8)}`) : chosen
  await writeFile(requestFile(data), JSON.stringify({ action, path: target, id }), { flag: "wx", mode: 0o600 })
}

async function inventory(root: string): Promise<Manifest["files"]> {
  const files: Manifest["files"] = []
  const walk = async (relative: string): Promise<void> => {
    const file = path.join(root, relative)
    if (!await exists(file)) return
    const info = await lstat(file)
    if (info.isSymbolicLink() || info.nlink > 1 && info.isFile()) throw new Error(`备份不接受链接文件：${relative}`)
    if (info.isDirectory()) {
      for (const name of await readdir(file)) await walk(path.join(relative, name))
      return
    }
    if (!info.isFile()) throw new Error(`不支持的文件：${relative}`)
    const hash = createHash("sha256")
    for await (const bytes of createReadStream(file)) hash.update(bytes)
    files.push({ path: relative.split(path.sep).join("/"), bytes: info.size, sha256: hash.digest("hex") })
  }
  for (const area of areas) await walk(area)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}
async function readManifest(folder: string): Promise<Manifest> {
  const file = path.join(folder, "stodex-backup.json")
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 20_000_000) throw new Error("请选择有效的 Stodex 资料备份")
  const value = JSON.parse(await readFile(file, "utf8")) as Manifest
  if (value.version !== 1 || !Array.isArray(value.files) || !value.files.every(item => typeof item.path === "string" &&
    /^(?:library|workbench)\//.test(item.path) && !item.path.split(/[\\/]/).includes("..") &&
    Number.isSafeInteger(item.bytes) && item.bytes >= 0 && /^[a-f0-9]{64}$/.test(item.sha256))) throw new Error("备份清单无效")
  return value
}

/** Called before the sidecar starts, so library snapshots cannot race normal writes. */
export async function performMaterialBackup(data: string) {
  const request = await pendingMaterialBackup(data)
  if (!request) return
  const source = await realpath(personalMaterialsRoot(data))
  if (request.action === "backup") {
    const staging = request.path + ".partial"
    if (!await exists(request.path)) {
      const before = await inventory(source)
      await mkdir(staging, { recursive: true })
      if (path.relative(await realpath(staging), staging)) throw new Error("备份目录发生变化")
      await inventory(staging)
      for (const area of areas) {
        if (await exists(path.join(source, area))) await cp(path.join(source, area), path.join(staging, area), { recursive: true, force: true })
      }
      if (JSON.stringify(await inventory(staging)) !== JSON.stringify(before) || JSON.stringify(await inventory(source)) !== JSON.stringify(before))
        throw new Error("备份期间文件发生变化，原资料保持不变")
      await writeFile(path.join(staging, "stodex-backup.json"), JSON.stringify({ version: 1, created: new Date().toISOString(), files: before }))
      await rename(staging, request.path)
    }
    const manifest = await readManifest(request.path)
    if (JSON.stringify(await inventory(request.path)) !== JSON.stringify(manifest.files)) throw new Error("备份校验失败")
  }
  if (request.action === "restore") {
    const manifest = await readManifest(request.path)
    if (JSON.stringify(await inventory(request.path)) !== JSON.stringify(manifest.files)) throw new Error("备份文件损坏或已修改，未替换资料")
    const staging = path.join(source, `.restore-${request.id}`)
    await mkdir(staging, { recursive: true })
    if (path.relative(await realpath(staging), staging)) throw new Error("恢复目录发生变化")
    await inventory(staging)
    // Retain the detached original for manual rollback; never delete it automatically.
    for (const area of areas) {
      const target = path.join(source, area)
      const staged = path.join(staging, area)
      const previous = path.join(source, `.${area}-before-restore-${request.id}`)
      if (!await exists(previous)) {
        await mkdir(target, { recursive: true })
        if ((await lstat(target)).isSymbolicLink()) throw new Error("资料目录发生变化")
        if (await exists(path.join(request.path, area))) await cp(path.join(request.path, area), staged, { recursive: true, force: true })
        else await mkdir(staged, { recursive: true })
        if (JSON.stringify((await inventory(staging)).filter(file => file.path.startsWith(area + "/"))) !== JSON.stringify(manifest.files.filter(file => file.path.startsWith(area + "/"))))
          throw new Error("恢复副本校验失败，尚未替换这部分资料")
        await rename(target, previous)
      }
      if (!await exists(target)) await rename(staged, target)
    }
    if (JSON.stringify(await inventory(source)) !== JSON.stringify(manifest.files)) throw new Error(`恢复校验失败，原资料保留在 ${source}`)
  }
  const message = request.action === "backup" ? `资料备份已完成：${request.path}` : `资料已恢复；恢复前的资料仍保留在 ${source}`
  await writeFile(path.join(data, "material-backup-result.json"), JSON.stringify({ message }))
  await cancelMaterialBackup(data)
  return message
}
