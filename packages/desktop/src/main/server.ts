import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { app } from "electron"
import { getLogger } from "./logging"
import { getUserShell, loadShellEnv } from "./shell-env"
import { getStore } from "./store"
import { DEFAULT_SERVER_URL_KEY } from "./store-keys"
import { spawnServerProcess } from "./server-process"

export { checkHealth } from "./server-process"
export type SidecarListener = { stop: () => Promise<void> }

export function getDefaultServerUrl(): string | null {
  const value = getStore().get(DEFAULT_SERVER_URL_KEY)
  return typeof value === "string" ? value : null
}

export function setDefaultServerUrl(url: string | null) {
  if (url) {
    getStore().set(DEFAULT_SERVER_URL_KEY, url)
    return
  }
  getStore().delete(DEFAULT_SERVER_URL_KEY)
}

export async function preferAppEnv(userDataPath: string) {
  const shell = process.platform === "win32" ? null : getUserShell()
  Object.assign(process.env, {
    ...(shell ? await loadShellEnv(shell, getLogger()) : null),
    STODEX_EXPERIMENTAL_ICON_DISCOVERY: "true",
    STODEX_EXPERIMENTAL_FILEWATCHER: "true",
    STODEX_CLIENT: "desktop",
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? userDataPath,
  })
}

export async function spawnLocalServer(
  hostname: string,
  port: number,
  password: string,
  options: {
    userDataPath: string
    onStdout?: (message: string) => void
    onStderr?: (message: string) => void
    onExit?: (code: number) => void
  },
) {
  if (hostname !== "127.0.0.1") throw new Error("Desktop server must bind to loopback")
  const resources = app.isPackaged
    ? process.resourcesPath
    : join(dirname(fileURLToPath(import.meta.url)), "../../resources")
  return spawnServerProcess({
    ...options,
    executable: join(resources, `stodex-cli${process.platform === "win32" ? ".exe" : ""}`),
    args: ["desktop-server"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEBUG: undefined,
      ...(process.platform === "linux" ? { LD_PRELOAD: undefined } : {}),
      ...(!app.isPackaged ? { STODEX_DISABLE_CHANNEL_DB: "1" } : {}),
      STODEX_PORT: String(port),
      STODEX_SERVER_USERNAME: "stodex",
      STODEX_SERVER_PASSWORD: password,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? options.userDataPath,
    },
    url: `http://${hostname}:${port}`,
    password,
  })
}
