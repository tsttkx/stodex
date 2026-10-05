import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { Box, Text, instances, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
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
import { PromptModelStatus, StatusLine } from "../src-ink/app"

test.each([40, 100])("model header yields to copy and restores the latest model and effort at %s columns", async columns => {
  const store = createStore({
    sessionID: "session", sessions: [{ id: "session" }], agents: [], providers: [],
    permissionMode: "default", messages: {}, pendingInputs: {}, variant: "high",
    notifications: { current: null, queue: [] },
    models: ["Luna", "Next model"].map(name => ({
      providerID: "test", modelID: name, model: { name, variants: { high: {}, low: {} }, limit: { context: 1000 } },
    })),
  } as unknown as AppState)
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.resume()
  let notifications: ReturnType<typeof useNotifications> | undefined
  function Harness() {
    notifications = useNotifications()
    return <Box width={columns} flexDirection="column">
      <PromptModelStatus />
      <Text>{"─".repeat(columns)}</Text>
      <Text>INPUT</Text>
      <StatusLine />
      <PromptInputNotifications />
    </Box>
  }
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
    <Harness />
  </AppStoreContext.Provider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const lines = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""))
  }
  try {
    const initial = lines()
    expect(initial[0]?.trim()).toBe("Luna · high")
    expect(initial[0]?.indexOf("Luna")).toBe(columns - "Luna · high".length - 2)
    expect(initial.join("\n").split("Luna")).toHaveLength(2)
    const inputRow = initial.findIndex(line => line.includes("INPUT"))
    expect(initial[inputRow + 1]).toContain("manual mode on")
    expect(initial[inputRow + 1]?.trimEnd().endsWith("0%")).toBe(true)
    expect(initial.slice(inputRow + 2).every(line => !line.trim())).toBe(true)
    notifications!.addNotification({ key: "selection-copied", text: "copied 10 chars to clipboard", priority: "immediate", timeoutMs: 1000 })
    await waitFor(() => lines()[0]?.includes("copied 10") === true, 500)
    expect(lines().join("\n")).not.toContain("Luna")
    expect(lines().findIndex(line => line.includes("INPUT"))).toBe(inputRow)
    store.setState(current => ({ ...current, modelID: "test/Next model", variant: "low" }))
    notifications!.addNotification({ key: "selection-copied", text: "copied 20 chars to clipboard", priority: "immediate", timeoutMs: 150 })
    await waitFor(() => lines()[0]?.includes("copied 20") === true, 500)
    expect(lines().join("\n")).not.toContain("Next model")
    expect(lines()[0]?.indexOf("copied")).toBe(columns - "copied 20 chars to clipboard".length - 2)
    await waitFor(() => lines()[0]?.includes("Next model · low") === true, 1000)
    expect(lines().findIndex(line => line.includes("INPUT"))).toBe(inputRow)
    expect(lines().join("\n")).not.toContain("copied")
    expect(lines().join("\n").split("Next model")).toHaveLength(2)
    notifications!.addNotification({ key: "other", text: "Saved", priority: "immediate", timeoutMs: 1000 })
    await waitFor(() => lines().some(line => line.includes("Saved")), 500)
    expect(lines()[0]?.trim()).toBe("Next model · low")
    expect(lines().findIndex(line => line.includes("Saved"))).toBeGreaterThan(inputRow)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test.each([60, 100])("selection copy notification sits above input, right aligned, at %s columns", (columns) => {
  const store = createStore({ notifications: {
    current: { key: "selection-copied", text: "copied 599 chars to clipboard", color: "suggestion", priority: "immediate" }, queue: [],
  } } as unknown as AppState)
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
      <Box width={columns} flexDirection="column">
        <PromptInputNotifications position="above-input" />
        <Text>{"─".repeat(columns)}</Text>
        <Text>INPUT</Text>
        <PromptInputNotifications />
      </Box>
    </AppStoreContext.Provider></ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false },
  )
  try {
    const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
    const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    const output = Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
    ).join("\n")
    const message = "copied 599 chars to clipboard"
    expect(output.split(message)).toHaveLength(2)
    expect(output.indexOf(message)).toBeLessThan(output.indexOf("INPUT"))
    expect(output).toContain(" ".repeat(columns - message.length - 2) + message)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("notification timers are independent across app stores", async () => {
  const first = renderNotifications()
  const second = renderNotifications()
  try {
    first.notifications().addNotification({ key: "first", text: "First", priority: "immediate", timeoutMs: 10_000 })
    second.notifications().addNotification({ key: "second", text: "Second", priority: "immediate", timeoutMs: 50 })
    first.notifications().removeNotification("first")
    await waitFor(() => second.store.getState().notifications.current === null, 500)
    expect(first.store.getState().notifications.current).toBeNull()
  } finally {
    first.instance.unmount()
    first.instance.cleanup()
    second.instance.unmount()
    second.instance.cleanup()
  }
})

test("notification timers stop after unmount and resume for the same app store", async () => {
  const first = renderNotifications()
  first.notifications().addNotification({ key: "pending", text: "Pending", priority: "low", timeoutMs: 100 })
  await Bun.sleep(10)
  first.instance.unmount()
  first.instance.cleanup()
  const snapshot = first.store.getState()
  await Bun.sleep(150)
  expect(first.store.getState()).toBe(snapshot)
  const resumed = renderNotifications(first.store)
  try {
    await waitFor(() => resumed.store.getState().notifications.current === null, 500)
    expect(resumed.store.getState().notifications.queue).toEqual([])
  } finally {
    resumed.instance.unmount()
    resumed.instance.cleanup()
  }
})

test("unmounting one notification consumer keeps the shared store timer running", async () => {
  const first = renderNotifications()
  const second = renderNotifications(first.store)
  try {
    first.notifications().addNotification({ key: "shared", text: "Shared", priority: "low", timeoutMs: 100 })
    await Bun.sleep(10)
    first.instance.unmount()
    first.instance.cleanup()
    await waitFor(() => second.store.getState().notifications.current === null, 500)
    expect(second.store.getState().notifications.queue).toEqual([])
  } finally {
    first.instance.unmount()
    first.instance.cleanup()
    second.instance.unmount()
    second.instance.cleanup()
  }
})

function renderNotifications(store = createStore({ notifications: { current: null, queue: [] } } as unknown as AppState)) {
  let notifications: ReturnType<typeof useNotifications>
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.resume()
  function Harness() {
    notifications = useNotifications()
    return <PromptInputNotifications />
  }
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}><Harness /></AppStoreContext.Provider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  return { store, instance, notifications: () => notifications }
}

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
