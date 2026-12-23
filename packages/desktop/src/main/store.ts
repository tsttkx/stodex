import Store from "electron-store"
import electron from "electron"
import log from "electron-log/main.js"
import { openProfileStore } from "./store-recovery"
import { rmSync } from "node:fs"
import { join } from "node:path"

import { isStoreName, SETTINGS_STORE } from "./store-keys"
import { deleteStoreFileIfEmpty } from "./store-cleanup"

const cache = new Map<string, Store>()

// We cannot instantiate the electron-store at module load time because
// module import hoisting causes this to run before app.setPath("userData", ...)
// in index.ts has executed, which would result in files being written to the default directory
// (e.g. bad: %APPDATA%\@stodex-ai\desktop\stodex.settings vs good: %APPDATA%\ai.stodex.desktop.dev\stodex.settings).
export function getStore(name = SETTINGS_STORE) {
  if (!isStoreName(name)) throw new Error("Invalid store name")
  const cached = cache.get(name)
  if (cached) return cached
  const cwd = electron.app.getPath("userData")
  const next = openProfileStore(
    cwd,
    name,
    () => new Store({ name, cwd, fileExtension: "", accessPropertiesByDotNotation: false, clearInvalidConfig: false }),
    (backup) => log.warn("Malformed profile store preserved", { backup }),
  )
  cache.set(name, next)
  return next
}

export function removeStoreFileIfEmpty(name: string) {
  if (deleteStoreFileIfEmpty(electron.app.getPath("userData"), name)) cache.delete(name)
}

export function removeStoreFile(name: string) {
  if (!isStoreName(name)) throw new Error("Invalid store name")
  rmSync(join(electron.app.getPath("userData"), name), { force: true })
  cache.delete(name)
}
