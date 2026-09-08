import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import {
  getNext,
  PromptInputNotifications,
  useNotifications,
} from "../src-ink/notifications"
import { AppStoreContext } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"

test("Claude notification priority order is preserved", () => {
  const low = { key: "low", text: "low", priority: "low" as const }
  const medium = { key: "medium", text: "medium", priority: "medium" as const }
  const high = { key: "high", text: "high", priority: "high" as const }
  expect(getNext([low, medium, high])).toBe(high)
  expect(getNext([])).toBeUndefined()
})

test("Claude notification queue supports immediate invalidation, folding, and removal", async () => {
  const store = createStore({
    notifications: { current: null, queue: [] },
  } as unknown as AppState)
  let notifications: ReturnType<typeof useNotifications> | undefined
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function Harness() {
    notifications = useNotifications()
    return <PromptInputNotifications />
  }

  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStoreContext.Provider value={store}>
        <Harness />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    notifications!.addNotification({ key: "base", text: "base", priority: "low", timeoutMs: 10_000 })
    expect(store.getState().notifications.current?.key).toBe("base")

    notifications!.addNotification({ key: "queued", text: "queued", priority: "high", timeoutMs: 10_000 })
    expect(store.getState().notifications.queue.map((notification) => notification.key)).toEqual(["queued"])

    notifications!.addNotification({
      key: "immediate",
      text: "immediate",
      priority: "immediate",
      timeoutMs: 10_000,
      invalidates: ["base"],
    })
    expect(store.getState().notifications.current?.key).toBe("immediate")
    expect(store.getState().notifications.queue.map((notification) => notification.key)).toEqual(["queued"])
    await waitFor(() => stripAnsi(chunks.join("")).includes("immediate"))

    notifications!.removeNotification("immediate")
    expect(store.getState().notifications.current?.key).toBe("queued")
    notifications!.removeNotification("queued")

    const fold = (accumulator: import("../src-ink/notifications").Notification, incoming: import("../src-ink/notifications").Notification) => ({
      key: "folded",
      text: `${"text" in accumulator ? accumulator.text : ""}+${"text" in incoming ? incoming.text : ""}`,
      priority: "medium" as const,
      timeoutMs: 10_000,
      fold,
    })
    notifications!.addNotification({ key: "folded", text: "one", priority: "medium", timeoutMs: 10_000, fold })
    notifications!.addNotification({ key: "folded", text: "two", priority: "medium", timeoutMs: 10_000, fold })
    expect(store.getState().notifications.current).toMatchObject({ key: "folded", text: "one+two" })
    notifications!.removeNotification("folded")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

async function waitFor(check: () => boolean, timeoutMs = 2_000) {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}
