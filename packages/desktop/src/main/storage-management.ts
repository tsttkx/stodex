import path from "node:path"
import { lstat, readdir, realpath, unlink } from "node:fs/promises"
import type { StorageReport } from "@stodex-ai/app/storage-management"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"

type Entry = { path: string; bytes: number; modified: number }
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
    const visit = async (folder: string, depth = 0): Promise<void> => {
      const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
      if (!info || info.isSymbolicLink()) return
      if (info.isDirectory()) {
        if (depth > 64 || (definition.shallow && depth)) return
        for (const entry of await readdir(folder)) await visit(path.join(folder, entry), depth + 1)
        return
      }
      if (!info.isFile()) return
      area.files++
      area.bytes += info.size
      largest.push({ path: folder, bytes: info.size })
      largest.sort((a, b) => b.bytes - a.bytes)
      if (largest.length > 30) largest.length = 30
      if (definition.clean && info.nlink === 1 && /\.(?:log|txt)(?:\.\d+)?$/i.test(folder) && info.mtimeMs < now - 7 * 86400_000) {
        area.cleanableBytes += info.size
        candidates.push({ path: folder, bytes: info.size, modified: info.mtimeMs })
      }
    }
    await visit(definition.path).catch(error => errors.push(`${definition.path}: ${String(error)}`))
    areas.push(area)
  }
  return { report: { areas, largest, errors } satisfies StorageReport, candidates }
}

/** Only unchanged files from a fresh, trusted scan of known log roots can be removed. */
export async function cleanStorageLogs(data: string, profile: string, candidates: Entry[]) {
  const fresh = await inspectStorage(data, profile)
  const allowed = new Map(fresh.candidates.map(file => [file.path, file]))
  let deletedBytes = 0
  for (const file of candidates) {
    const current = allowed.get(file.path)
    if (!current || current.bytes !== file.bytes || current.modified !== file.modified) continue
    if (path.relative(await realpath(file.path), file.path)) continue
    const info = await lstat(file.path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== file.bytes || info.mtimeMs !== file.modified) continue
    await unlink(file.path)
    deletedBytes += file.bytes
  }
  return deletedBytes
}
