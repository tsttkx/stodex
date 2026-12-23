import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { isStoreName } from "./store-keys"

export function openProfileStore<T>(root: string, name: string, open: () => T, recovered: (file: string) => void) {
  if (!isStoreName(name)) throw new Error("Invalid store name")
  const file = join(root, name)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid profile store file")
  try {
    return open()
  } catch (error) {
    if (!info || !(error instanceof SyntaxError)) throw error
    if (!/^(?:default\.dat|stodex\.(?:settings|updater|.+\.dat))$/.test(name)) throw error

    // Never reset on permission, I/O or schema errors. Only isolate the malformed
    // bytes we actually opened, retaining the original for manual recovery.
    const content = readFileSync(file, "utf8")
    if (validJson(content)) throw error
    const current = lstatSync(file)
    if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino ||
      current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) throw error
    const backup = name + ".damaged-" + randomUUID()
    renameSync(file, join(root, backup))
    recovered(backup)
    return open()
  }
}

function validJson(value: string) {
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}
