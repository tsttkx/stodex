import { stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

export type WorkerCacheFile = {
  path: string
  size: number
  mtimeMs: number
  ctimeMs: number
}

export type WorkerCacheManifest = {
  version: 1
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
  if (!value.files.some((file) => file.path === value.entry) &&
    !value.files.some((file) => path.resolve(directory, file.path) === entry)) return
  const valid = await Promise.all(
    value.files.map(async (file) => {
      const current = await stat(path.resolve(directory, file.path)).catch(() => undefined)
      return (
        current?.isFile() &&
        current.size === file.size &&
        current.mtimeMs === file.mtimeMs &&
        current.ctimeMs === file.ctimeMs
      )
    }),
  )
  return valid.every(Boolean) ? entry : undefined
}

function isManifest(value: unknown): value is WorkerCacheManifest {
  if (!value || typeof value !== "object") return false
  if (!("version" in value) || value.version !== 1) return false
  if (!("bun" in value) || typeof value.bun !== "string") return false
  if (!("platform" in value) || typeof value.platform !== "string") return false
  if (!("arch" in value) || typeof value.arch !== "string") return false
  if (!("entry" in value) || typeof value.entry !== "string") return false
  if (!("files" in value) || !Array.isArray(value.files) || value.files.length === 0) return false
  return value.files.every((file: unknown) => {
    if (!file || typeof file !== "object") return false
    return (
      "path" in file &&
      typeof file.path === "string" &&
      "size" in file &&
      typeof file.size === "number" &&
      Number.isFinite(file.size) &&
      "mtimeMs" in file &&
      typeof file.mtimeMs === "number" &&
      Number.isFinite(file.mtimeMs) &&
      "ctimeMs" in file &&
      typeof file.ctimeMs === "number" &&
      Number.isFinite(file.ctimeMs)
    )
  })
}
