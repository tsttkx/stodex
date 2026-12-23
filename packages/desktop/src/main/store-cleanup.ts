import { lstat, readdir, readFile, unlink } from "node:fs/promises"
import { lstatSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { isStoreName } from "./store-keys"

// electron-store writes an empty object as two bytes. Read only candidates
// that could be that representation, allowing a BOM and line ending.
const EMPTY_STORE_MAX_BYTES = 8

// Runs under the single instance lock, before any window can start writing.
// Old and infrequently opened drafts may still be the only copy of unsent work.
export async function cleanupStoreFiles(userDataPath: string) {
  const entries = (await readdir(userDataPath, { withFileTypes: true })).filter(
    (entry) => entry.isFile() && isScopedStore(entry.name),
  )
  const deleted: string[] = []
  const clean = async (entry: (typeof entries)[number]) => {
    const file = join(userDataPath, entry.name)
    const info = await lstat(file).catch(() => undefined)
    if (!info?.isFile() || info.nlink !== 1 || info.size > EMPTY_STORE_MAX_BYTES) return
    const raw = await readFile(file, "utf8").catch(() => undefined)
    if (raw === undefined || !emptyContent(raw)) return
    const current = await lstat(file).catch(() => undefined)
    if (!current?.isFile() || current.nlink !== 1 || current.ino !== info.ino ||
      current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) return
    await unlink(file).then(() => deleted.push(entry.name), () => undefined)
  }

  for (let i = 0; i < entries.length; i += 16) await Promise.all(entries.slice(i, i + 16).map(clean))
  return { scanned: entries.length, deleted }
}

export function deleteStoreFileIfEmpty(userDataPath: string, name: string) {
  if (!isScopedStore(name)) return false

  const file = join(userDataPath, name)
  // Keep the check and removal in the same event turn as the synchronous store write.
  const stats = lstatSync(file, { throwIfNoEntry: false })
  if (!stats?.isFile() || stats.nlink !== 1 || stats.size > EMPTY_STORE_MAX_BYTES) return false
  if (!emptyContent(readFileSync(file, "utf8"))) return false
  unlinkSync(file)
  return true
}

function isScopedStore(name: string) {
  return isStoreName(name) && /^stodex\.(?:draft|workspace)\..+\.dat$/.test(name)
}

function emptyContent(raw: string) {
  if (raw.trim() === "") return true

  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length === 0
  } catch {
    return false
  }
}
