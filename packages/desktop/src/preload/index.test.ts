import { expect, test } from "bun:test"

test.each(["wsl", "updater-retry", "updater-concurrent-retry"])(
  "preload preserves subscription ownership: %s",
  async (scenario) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { expect, mock } from "bun:test"
      const channels = []
      const clipboardWrites = []
      const listeners = new Map()
      let api
      let attempts = 0
      const contextBridge = { exposeInMainWorld(name, value) { api = value } }
      const ipcRenderer = {
        on(channel, listener) { const set = listeners.get(channel) ?? new Set(); set.add(listener); listeners.set(channel, set) },
        removeListener(channel, listener) { listeners.get(channel)?.delete(listener) },
        invoke(channel, ...args) {
          channels.push(channel)
          if (channel === "write-clipboard-text") clipboardWrites.push(args)
          if (channel === "updater-subscribe" && ++attempts === 1) return Promise.reject(new Error("Subscription unavailable"))
          return Promise.resolve()
        },
      }
      mock.module("electron", () => ({ contextBridge, ipcRenderer, webUtils: {} }))
      expect((await import("electron")).contextBridge).toBe(contextBridge)
      await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)})
      if (${JSON.stringify(scenario)} === "wsl") {
        const received = []
        const callback = (value) => received.push(value)
        const first = api.wslServers.subscribe(callback)
        const second = api.wslServers.subscribe(callback)
        first()
        first()
        expect(channels.filter((channel) => channel === "wsl-servers-unsubscribe")).toHaveLength(0)
        listeners.get("wsl-servers-event")?.forEach((listener) => listener(null, "still subscribed"))
        expect(received).toEqual(["still subscribed"])
        second()
        second()
        expect(channels).toEqual(["wsl-servers-subscribe", "wsl-servers-unsubscribe"])
        expect(listeners.get("wsl-servers-event")?.size).toBe(0)
      } else {
        const received = []
        const failed = api.updater.subscribe((value) => received.push(["failed", value]))
        if (${JSON.stringify(scenario)} === "updater-concurrent-retry") {
          const another = api.updater.subscribe((value) => received.push(["another failed", value]))
          const results = await Promise.allSettled([failed, another])
          expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"])
        } else {
          await expect(failed).rejects.toThrow("Subscription unavailable")
        }
        expect(listeners.get("updater-state")?.size).toBe(0)
        const callback = (value) => received.push(value)
        const first = await api.updater.subscribe(callback)
        const second = await api.updater.subscribe(callback)
        expect(attempts).toBe(2)
        first()
        first()
        listeners.get("updater-state")?.forEach((listener) => listener(null, { status: "ready", version: "1.2.3" }))
        expect(received).toEqual([{ status: "ready", version: "1.2.3" }])
        second()
        second()
        expect(channels.filter((channel) => channel === "updater-unsubscribe")).toHaveLength(1)
        expect(listeners.get("updater-state")?.size).toBe(0)
      }
      const text = "Stodex 表格链接\\nstodex://open-table?item=fixture"
      await api.writeClipboardText(text)
      expect(clipboardWrites).toEqual([[text]])
      `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" })
  },
)
