import { constants, type Stats } from "node:fs"
import { lstat, open } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

export type WorkerCacheFile = {
  path: string
  size: number
  mtimeMs: number
  ctimeMs: number
  role?: "input" | "output"
  mode?: number
  sha256?: string
}

export type WorkerCacheManifest = {
  version: 1 | 2
  bun: string
  platform: string
  arch: string
  entry: string
  files: WorkerCacheFile[]
}

/** A development build is usable only while all of its inputs and assets still match. */
export async function cachedWorker(manifest = new URL("../../../dist/worker/cache.json", import.meta.url)) {
  const value: unknown = await Bun.file(manifest)
    .json()
    .catch(() => undefined)
  if (!isManifest(value)) return
  if (value.bun !== Bun.version || value.platform !== process.platform || value.arch !== process.arch) return
  const directory = path.dirname(fileURLToPath(manifest))
  const entry = path.resolve(directory, value.entry)
  const entryFile = value.files.find((file) => (value.version === 1 || file.role === "output") &&
    (file.path === value.entry || path.resolve(directory, file.path) === entry))
  if (!entryFile) return
  const changed = new Map<WorkerCacheFile, Stats>()
  const window = value.version === 1 ? value.files.length : 128
  const groups = value.version === 1 ? [value.files] : verificationOrder(value.files, entryFile, window)
  for (const group of groups) {
    for (let start = 0; start < group.length; start += window) {
      const checks = await Promise.all(group.slice(start, start + window).map(async (file) => {
        const filename = path.resolve(directory, file.path)
        const current = await lstat(filename).catch(() => undefined)
        if (!current?.isFile() || current.size !== file.size || (value.version === 2 && current.mode !== file.mode)) return false
        if (current.mtimeMs === file.mtimeMs && current.ctimeMs === file.ctimeMs) return true
        if (value.version !== 2 || file.role !== "input" || !file.sha256) return false
        return { file, filename, current, sha256: file.sha256 }
      }))
      if (checks.includes(false)) return
      const drifted = checks.filter(check => typeof check === "object")
      for (let offset = 0; offset < drifted.length; offset += 32) {
        const valid = await Promise.all(drifted.slice(offset, offset + 32).map(async check => {
          changed.set(check.file, check.current)
          return await stableWorkerInputDigest(check.filename, check.current).catch(() => undefined) === check.sha256
        }))
        if (valid.includes(false)) return
      }
    }
  }
  if (!changed.size) return entry
  // Other inputs or outputs can change while a drifted file is being read.
  // Recheck the observed stamps before handing back this build.
  const unchanged = await Promise.all(value.files.map(async (file) => {
    const current = await lstat(path.resolve(directory, file.path)).catch(() => undefined)
    if (!current?.isFile()) return false
    const observed = changed.get(file)
    if (observed) return sameWorkerFile(observed, current)
    return current.size === file.size && current.mode === file.mode && current.mtimeMs === file.mtimeMs && current.ctimeMs === file.ctimeMs
  }))
  if (unchanged.every(Boolean)) return entry
}

function verificationOrder(files: WorkerCacheFile[], entry: WorkerCacheFile, window: number) {
  const workspace: WorkerCacheFile[] = []
  const outputs: WorkerCacheFile[] = []
  const dependencies: WorkerCacheFile[] = []
  for (const file of files) {
    if (file === entry) continue
    if (file.role === "output") outputs.push(file)
    else if (/(?:^|[/\\])node_modules(?:[/\\]|$)/.test(file.path)) dependencies.push(file)
    else workspace.push(file)
  }
  // The executable, local changes, and generated chunks can disqualify a build
  // before scheduling its installed packages. Every hit still checks all files.
  return [[entry], workspace.slice(0, window), outputs, workspace.slice(window), dependencies]
}

/** Hash exactly the observed regular file; reject replacement or edits during the read. */
export async function stableWorkerInputDigest(filename: string, observed: Stats) {
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  let digest: string
  try {
    if (!sameWorkerFile(observed, await handle.stat())) return
    digest = new Bun.CryptoHasher("sha256").update(await handle.readFile()).digest("hex")
    if (!sameWorkerFile(observed, await handle.stat())) return
  } finally {
    await handle.close()
  }
  // The handle can still refer to an unlinked file whose pathname was replaced.
  if (sameWorkerFile(observed, await lstat(filename))) return digest
}

function sameWorkerFile(left: Stats, right: Stats) {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino &&
    left.mode === right.mode && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

function isManifest(value: unknown): value is WorkerCacheManifest {
  if (!value || typeof value !== "object") return false
  if (!("version" in value) || (value.version !== 1 && value.version !== 2)) return false
  if (!("bun" in value) || typeof value.bun !== "string") return false
  if (!("platform" in value) || typeof value.platform !== "string") return false
  if (!("arch" in value) || typeof value.arch !== "string") return false
  if (!("entry" in value) || typeof value.entry !== "string") return false
  if (!("files" in value) || !Array.isArray(value.files) || value.files.length === 0) return false
  return value.files.every((file: unknown) => {
    if (!file || typeof file !== "object") return false
    return (
      "path" in file &&
      typeof file.path === "string" && file.path.length > 0 &&
      "size" in file &&
      typeof file.size === "number" &&
      Number.isSafeInteger(file.size) && file.size >= 0 &&
      "mtimeMs" in file &&
      typeof file.mtimeMs === "number" &&
      Number.isFinite(file.mtimeMs) &&
      "ctimeMs" in file &&
      typeof file.ctimeMs === "number" &&
      Number.isFinite(file.ctimeMs) &&
      (value.version === 1 || (
        "mode" in file && typeof file.mode === "number" && Number.isSafeInteger(file.mode) && file.mode >= 0 &&
        "role" in file && (file.role === "output" ? !("sha256" in file) :
          file.role === "input" && "sha256" in file && typeof file.sha256 === "string" && /^[0-9a-f]{64}$/.test(file.sha256))
      ))
    )
  })
}
