import { app } from "electron"
import log from "electron-log/main.js"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { CHANNEL } from "./constants"
import { getStore } from "./store"

const TAURI_MIGRATED_KEY = "tauriMigrated"
const NAME_MIGRATED_KEY = "stodexNameMigrated"

// Resolve the directory where Tauri stored its .dat files for the given app identifier.
// Mirrors Tauri's AppLocalData / AppData resolution per OS.
function tauriDir(id: string) {
  switch (process.platform) {
    case "darwin":
      return join(homedir(), "Library", "Application Support", id)
    case "win32":
      return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), id)
    default:
      return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), id)
  }
}

// The Tauri app identifier changes between dev/beta/prod builds.
const TAURI_APP_IDS: Record<string, string> = {
  dev: "ai.stodex.desktop.dev",
  beta: "ai.stodex.desktop.beta",
  prod: "ai.stodex.desktop",
}
function tauriAppId() {
  return app.isPackaged ? TAURI_APP_IDS[CHANNEL] : "ai.stodex.desktop.dev"
}

// Migrate a single Tauri .dat file into the corresponding electron-store.
// `stodex.settings.dat` is special: it maps to the `stodex.settings` store
// (the electron-store name without the `.dat` extension). All other .dat files
// keep their full filename as the electron-store name so they match what the
// renderer already passes via IPC (e.g. `"default.dat"`, `"stodex.global.dat"`).
function migrateFile(datPath: string, filename: string) {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(datPath, "utf-8"))
  } catch {
    log.warn("tauri migration: failed to parse", filename)
    return
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    log.warn("tauri migration: expected an object", filename)
    return
  }

  // stodex.settings.dat → the electron settings store ("stodex.settings").
  // All other .dat files keep their full filename as the store name so they match
  // what the renderer passes via IPC (e.g. "default.dat", "stodex.global.dat").
  const canonical = filename.replace(/^opencode\./, "stodex.")
  const storeName = canonical === "stodex.settings.dat" ? "stodex.settings" : canonical
  const target = getStore(storeName)
  const migrated: string[] = []
  const skipped: string[] = []

  for (const [key, value] of Object.entries(data)) {
    // Don't overwrite values the user has already set in the Electron app.
    if (target.has(key)) {
      skipped.push(key)
      continue
    }
    target.set(key, value)
    migrated.push(key)
  }

  log.log("tauri migration: migrated", filename, "→", storeName, { migrated: migrated.length, skipped: skipped.length })
}

export function migrate() {
  if (!getStore().get(NAME_MIGRATED_KEY)) {
    const legacyID = tauriAppId().replace(/^ai\.stodex\./, "ai.opencode.")
    const directories = new Set([join(app.getPath("appData"), legacyID), tauriDir(legacyID)])
    for (const directory of directories) {
      if (!existsSync(directory)) continue
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        if (!entry.name.startsWith("opencode.") && entry.name !== "default.dat") continue
        migrateFile(join(directory, entry.name), entry.name)
      }
    }
    getStore().set(NAME_MIGRATED_KEY, true)
  }

  if (getStore().get(TAURI_MIGRATED_KEY)) {
    log.log("tauri migration: already done, skipping")
    return
  }

  const dir = tauriDir(tauriAppId())
  log.log("tauri migration: starting", { dir })

  if (!existsSync(dir)) {
    log.log("tauri migration: no tauri data directory found, nothing to migrate")
    getStore().set(TAURI_MIGRATED_KEY, true)
    return
  }

  for (const filename of readdirSync(dir)) {
    if (!filename.endsWith(".dat")) continue
    migrateFile(join(dir, filename), filename)
  }

  log.log("tauri migration: complete")
  getStore().set(TAURI_MIGRATED_KEY, true)
}
