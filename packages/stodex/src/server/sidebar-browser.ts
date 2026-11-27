import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { mkdir, stat, unlink, writeFile } from "node:fs/promises"
import { Flock } from "@stodex-ai/core/util/flock"
import { Global } from "@stodex-ai/core/global"
import type { BrowserAction, BrowserNotice } from "@stodex-ai/schema/sidebar-browser"
import driverSource from "./sidebar-browser-driver.cjs" with { type: "text" }

type Listener = (data: Uint8Array | BrowserNotice) => void
let shared: ReturnType<typeof startDriver> | undefined

// On Windows Chromium uses extra debugging pipe descriptors that Bun cannot
// pass to a child. Keep the browser and its private debugging pipe inside Node.
function startDriver() {
  const driver = spawn("node", ["-e", driverSource, require.resolve("playwright-core")], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  })
  const tabs = new Map<string, Listener>()
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  let sequence = 0
  const lines = createInterface({ input: driver.stdout })
  lines.on("line", (line) => {
    const packet = JSON.parse(line)
    if (packet.id) {
      const waiter = pending.get(packet.id)
      pending.delete(packet.id)
      if (packet.error) waiter?.reject(new Error(packet.error))
      else waiter?.resolve()
      return
    }
    tabs.get(packet.tab)?.(packet.frame ? Buffer.from(packet.frame, "base64") : packet.notice)
  })
  const stop = () => {
    if (shared?.tabs === tabs) shared = undefined
    const error = new Error("The sidebar browser driver disconnected.")
    for (const waiter of pending.values()) waiter.reject(error)
    for (const send of tabs.values()) send({ type: "error", text: error.message })
    pending.clear()
    tabs.clear()
  }
  driver.once("error", stop)
  driver.once("exit", stop)
  driver.stdin.on("error", stop)
  const request = (tab: string, action: BrowserAction | { type: "open" | "close" }) =>
    new Promise<void>((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      driver.stdin.write(JSON.stringify({ id, tab, action }) + "\n")
    })
  return { tabs, request, end: () => driver.stdin.end() }
}

const disabledFile = (data: string) => path.join(data, "marketplace", "disabled-browser")
export async function sidebarBrowserEnabled(data: string) {
  return stat(disabledFile(data)).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return true
    throw error
  })
}

export async function setSidebarBrowserEnabled(data: string, enabled: boolean) {
  const file = disabledFile(data)
  return Flock.withLock("builtin-browser:" + file, async () => {
    if (enabled) await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error })
    else {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, "")
      const driver = shared
      shared = undefined
      driver?.end()
    }
    return enabled
  })
}

export async function openSidebarBrowser(send: Listener, data = Global.make().data) {
  return Flock.withLock("builtin-browser:" + disabledFile(data), async () => {
    if (!await sidebarBrowserEnabled(data)) throw new Error("Browser control is disabled")
    return attachTab(send)
  })
}

async function attachTab(send: Listener) {
  const driver = (shared ??= startDriver())
  if (driver.tabs.size >= 16) throw new Error("Too many browser tabs are open.")
  const tab = randomUUID()
  driver.tabs.set(tab, send)
  function release() {
    driver.tabs.delete(tab)
    if (driver.tabs.size || shared !== driver) return
    shared = undefined
    driver.end()
  }
  await driver.request(tab, { type: "open" }).catch((error) => {
    release()
    throw error
  })
  return {
    input: (action: BrowserAction) => driver.request(tab, action),
    close: async () => {
      if (!driver.tabs.has(tab)) return
      driver.tabs.delete(tab)
      try {
        await driver.request(tab, { type: "close" })
      } finally {
        release()
      }
    },
  }
}
