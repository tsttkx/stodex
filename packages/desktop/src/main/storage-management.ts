import path from "node:path"
import { lstat, readdir, realpath, unlink } from "node:fs/promises"
import type { StorageReport } from "@stodex-ai/app/storage-management"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"

type Entry = { path: string; bytes: number; modified: number; changed: number; inode: number; device: number }
const logName = /\.log(?:\.\d+)?$/i
const retention = 7 * 86400_000

export async function inspectStorage(data: string, profile: string, now = Date.now()) {
  const materials = await realpath(personalMaterialsRoot(data))
  const definitions: { id: string; path: string; shallow?: boolean; clean?: boolean }[] = [
    { id: "library", path: path.join(materials, "library") },
    { id: "workbench", path: path.join(materials, "workbench") },
    { id: "sessions", path: data, shallow: true },
    { id: "history", path: path.join(data, "storage") },
    { id: "logs", path: path.join(data, "log"), clean: true },
    { id: "desktop-logs", path: path.join(profile, "logs"), clean: true },
    { id: "cache", path: path.join(profile, "Cache") },
    { id: "code-cache", path: path.join(profile, "Code Cache") },
  ]
  for (const root of new Set([data, materials, profile])) {
    for (const entry of await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return []
    })) {
      const target = path.join(root, entry.name)
      if (!entry.isDirectory() || entry.isSymbolicLink() || definitions.some(area => area.path === target) ||
        root === data && ["library", "workbench"].includes(entry.name)) continue
      definitions.push({ id: entry.name, path: target })
    }
  }
  const errors: string[] = []
  const largest: StorageReport["largest"] = []
  const candidates: Entry[] = []
  const areas: StorageReport["areas"] = []
  for (const definition of definitions) {
    const area = { id: definition.id, path: definition.path, bytes: 0, files: 0, cleanableBytes: 0 }
    const queue = [{ folder: definition.path, depth: 0 }]
    const visit = async ({ folder, depth }: (typeof queue)[number]) => {
      const info = await lstat(folder)
      if (info.isSymbolicLink()) return
      if (info.isDirectory()) {
        if (depth > 64 || (definition.shallow && depth)) return
        const entries = await readdir(folder, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.isSymbolicLink() || (definition.shallow && !entry.isFile())) continue
          queue.push({ folder: path.join(folder, entry.name), depth: depth + 1 })
        }
        return
      }
      if (!info.isFile()) return
      area.files++
      area.bytes += info.size
      const last = largest[29]
      if (!last || info.size > last.bytes || (info.size === last.bytes && folder < last.path)) {
        largest.push({ path: folder, bytes: info.size })
        largest.sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1))
        if (largest.length > 30) largest.pop()
      }
      if (definition.clean && info.nlink === 1 && logName.test(folder) && info.mtimeMs < now - retention) {
        area.cleanableBytes += info.size
        candidates.push({ path: folder, bytes: info.size, modified: info.mtimeMs, changed: info.ctimeMs, inode: info.ino, device: info.dev })
      }
    }
    // Cap outstanding filesystem operations even for deep directories with high fan-out.
    while (queue.length) {
      await Promise.all(queue.splice(-16).map(entry => visit(entry).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") errors.push(`${entry.folder}: ${String(error)}`)
      })))
    }
    areas.push(area)
  }
  return { report: { areas, largest, errors } satisfies StorageReport, candidates }
}

/** Candidates never come from the renderer. Recheck the identity and location of each approved log. */
export async function cleanStorageLogs(data: string, profile: string, candidates: Entry[]) {
  const roots = [path.join(data, "log"), path.join(profile, "logs")]
  const cutoff = Date.now() - retention
  let deletedBytes = 0
  for (const file of candidates) {
    if (!logName.test(file.path) || file.modified >= cutoff || path.resolve(file.path) !== file.path) continue
    if (!roots.some(root => {
      const relative = path.relative(root, file.path)
      return relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)
    })) continue
    const canonical = await realpath(file.path).catch(() => undefined)
    if (!canonical || path.relative(canonical, file.path)) continue
    const info = await lstat(file.path).catch(() => undefined)
    if (!info?.isFile() || info.nlink !== 1 || info.size !== file.bytes || info.mtimeMs !== file.modified ||
      info.ctimeMs !== file.changed || info.ino !== file.inode || info.dev !== file.device) continue
    await unlink(file.path).then(() => {
      deletedBytes += file.bytes
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
  return deletedBytes
}
