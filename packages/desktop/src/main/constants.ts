import { app } from "electron"

type Channel = "dev" | "beta" | "prod"
const raw = import.meta.env.STODEX_CHANNEL
export const CHANNEL: Channel = raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const UPDATER_ENABLED = app.isPackaged && CHANNEL !== "dev" && process.env.STODEX_TEST_ONBOARDING !== "1"
export const BACKGROUND_TEST_WINDOW = process.env.STODEX_TEST_ONBOARDING === "1" && process.env.STODEX_TEST_BACKGROUND === "1"
