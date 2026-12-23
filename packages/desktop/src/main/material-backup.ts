import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { cp, link, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"

import { backupRequestPath, pendingMaterialsMove, withMaterialsLock } from "./material-storage"

const areas = ["library", "workbench"] as const
type Request = { action: "backup" | "restore"; path: string; id: string; manifestHash?: string; source?: string }
type Manifest = { version: 1; id?: string; created: string; files: { path: string; bytes: number; sha256: string }[] }
const exists = async (file: string) => !!await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
export async function pendingMaterialBackup(data: string): Promise<Request | undefined> {
  if (!await exists(backupRequestPath(data))) return
  const info = await lstat(backupRequestPath(data))
  if (!info.isFile() || info.isSymbolicLink() || info.size > 256_000) throw new Error("资料备份请求文件异常，已停止")
  const value: unknown = JSON.parse(await readFile(backupRequestPath(data), "utf8"))
  if (!value || typeof value !== "object" || !("action" in value) || (value.action !== "backup" && value.action !== "restore") ||
    !("path" in value) || typeof value.path !== "string" || !path.isAbsolute(value.path) ||
    ("manifestHash" in value && (typeof value.manifestHash !== "string" || !/^[a-f0-9]{64}$/.test(value.manifestHash))) ||
    ("source" in value && (typeof value.source !== "string" || !path.isAbsolute(value.source))) ||
    !("id" in value) || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)) throw new Error("Invalid backup request")
  return value as Request
}
async function clearRequest(data: string) {
  if (await exists(backupRequestPath(data))) await unlink(backupRequestPath(data))
}

export async function cancelMaterialBackup(data: string) {
  await withMaterialsLock(data, () => clearRequest(data))
}

async function writeRecord(destination: string, value: object, exclusive = false) {
  const temporary = destination + "." + randomUUID()
  await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true })
  if (!exclusive) return rename(temporary, destination)
  try {
    await link(temporary, destination)
  } finally {
    await unlink(temporary)
  }
}

/** A failed restore rolls back before the backend can open partially restored data. */
export async function materialBackupAtStartup(data: string) {
  if (!await exists(backupRequestPath(data))) return
  return withMaterialsLock(data, () => recoverOrRun(data))
}

async function recoverOrRun(data: string) {
  const request = await pendingMaterialBackup(data)
  if (!request) return
  const source = await realpath(personalMaterialsRoot(data))
  if (request.source && path.relative(request.source, source)) throw new Error("资料位置已变更，已停止备份或恢复")
  const rollback = path.join(data, `material-restore-rollback-${request.id}.json`)
  const recover = async (message: string) => {
    if (request.action === "restore") {
      // Keep a durable marker until both areas are back. A crash during rollback
      // must not resume the original restore on the next start.
      await writeRecord(rollback, { message })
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
    await writeRecord(path.join(data, "material-backup-result.json"), { message: `${request.action === "restore" ? "恢复失败，已退回原资料" : "备份失败，原资料保持不变"}：${message}` })
    await clearRequest(data)
    if (await exists(rollback)) await unlink(rollback)
  }
  if (await exists(rollback)) {
    const result = JSON.parse(await readFile(rollback, "utf8")) as { message: string }
    return recover(result.message)
  }
  try { return await runBackup(data, request, source) }
  catch (error) { return recover(error instanceof Error ? error.message : String(error)) }
}
export async function scheduleMaterialBackup(data: string, action: Request["action"], selected: string) {
  return withMaterialsLock(data, async () => {
    if (await pendingMaterialsMove(data)) throw new Error("请先完成或取消资料迁移")
    if (await pendingMaterialBackup(data)) throw new Error("已有待处理的资料备份或恢复")
    const source = await realpath(personalMaterialsRoot(data))
    const chosen = await realpath(selected)
    validateOutside(chosen, [await realpath(data), source])
    const manifestHash = action === "restore" ? (await readManifest(chosen)).hash : undefined
    const id = randomUUID()
    const target = action === "backup" ? path.join(chosen, `Stodex-backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${id.slice(0, 8)}`) : chosen
    await writeRecord(backupRequestPath(data), { action, path: target, id, source, manifestHash }, true)
  })
}

function validateOutside(chosen: string, roots: string[]) {
  for (const root of roots) {
    const relative = path.relative(root, chosen)
    if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)))
      throw new Error("请选择 Stodex 数据目录之外的位置")
  }
}

async function inventory(root: string): Promise<Manifest["files"]> {
  const files: Manifest["files"] = []
  const walk = async (relative: string): Promise<void> => {
    const file = path.join(root, relative)
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" || relative.includes(path.sep)) throw error
    })
    if (!info) return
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
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}
async function readManifest(folder: string) {
  const file = path.join(folder, "stodex-backup.json")
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 20_000_000) throw new Error("请选择有效的 Stodex 资料备份")
  const raw = await readFile(file, "utf8")
  const value = JSON.parse(raw) as Manifest
  if (!value || value.version !== 1 || !Array.isArray(value.files) || !value.files.every(item => item && typeof item.path === "string" &&
    /^(?:library|workbench)\//.test(item.path) && !item.path.includes("\\") && item.path.split("/").every(part => part && part !== "." && part !== "..") &&
    Number.isSafeInteger(item.bytes) && item.bytes >= 0 && /^[a-f0-9]{64}$/.test(item.sha256))) throw new Error("备份清单无效")
  const files = value.files.map(item => ({ path: item.path, bytes: item.bytes, sha256: item.sha256 }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { id: value.id, files, hash: createHash("sha256").update(raw).digest("hex") }
}

/** Called before the sidecar starts, so library snapshots cannot race normal writes. */
export async function performMaterialBackup(data: string) {
  return withMaterialsLock(data, async () => {
    const request = await pendingMaterialBackup(data)
    if (!request) return
    return runBackup(data, request, await realpath(personalMaterialsRoot(data)))
  })
}

async function runBackup(data: string, request: Request, source: string) {
  const selected = request.action === "backup" ? path.dirname(request.path) : request.path
  const canonical = await realpath(selected)
  if (path.relative(canonical, selected) || (request.source && path.relative(request.source, source)))
    throw new Error("资料或备份目录发生变化，已停止操作")
  validateOutside(canonical, [await realpath(data), source])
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
      await writeRecord(path.join(staging, "stodex-backup.json"), { version: 1, id: request.id, created: new Date().toISOString(), files: before })
      await rename(staging, request.path)
    }
    if (path.relative(await realpath(request.path), request.path)) throw new Error("备份目录发生变化")
    const manifest = await readManifest(request.path)
    if ((request.source && manifest.id !== request.id) || JSON.stringify(await inventory(request.path)) !== JSON.stringify(manifest.files)) throw new Error("备份校验失败")
  }
  if (request.action === "restore") {
    const manifest = await readManifest(request.path)
    if ((request.manifestHash && request.manifestHash !== manifest.hash) ||
        JSON.stringify(await inventory(request.path)) !== JSON.stringify(manifest.files)) throw new Error("备份文件损坏或已修改，未替换资料")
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
  await writeRecord(path.join(data, "material-backup-result.json"), { message })
  await clearRequest(data)
  return message
}
