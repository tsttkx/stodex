import { app } from "electron"

type Channel = "dev" | "beta" | "prod"
const raw = import.meta.env.STODEX_CHANNEL
export const CHANNEL: Channel = raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const SIGNED_UPDATES = process.platform === "win32" && import.meta.env.STODEX_SIGNED_UPDATES
export const UPDATER_NOTIFY_ONLY = Boolean(import.meta.env.STODEX_DESKTOP_UNSIGNED) && !SIGNED_UPDATES
export const UPDATER_ENABLED =
  app.isPackaged &&
  CHANNEL !== "dev" &&
  (process.env.STODEX_TEST_ONBOARDING !== "1" ||
    (import.meta.env.STODEX_DESKTOP_UNSIGNED && process.env.STODEX_TEST_UPDATE_CHECK === "1"))
export const WINDOWS_PUBLISHER = String(import.meta.env.STODEX_WINDOWS_PUBLISHER ?? "")
export const BACKGROUND_TEST_WINDOW = process.env.STODEX_TEST_ONBOARDING === "1" && process.env.STODEX_TEST_BACKGROUND === "1"
