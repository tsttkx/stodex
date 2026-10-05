import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import stripAnsi from "strip-ansi"
import { PromptModelStatus, StatusLine } from "../src-ink/app"
import { adaptSessionMessages, AppStoreContext } from "../src-ink/state"
import type { AppState, MessageBundle } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import { contextUsageMessage } from "../src-ink/context-progress"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import type { SessionMessage } from "@opencode-ai/sdk/v2"

test("StatusLine ignores parent input renders but updates from store changes", async () => {
  let tokenReads = 0
  const store = createStore({
    sessionID: "session",
    permissionMode: "default",
    sessions: [
      {
        id: "session",
        model: { providerID: "test", id: "model" },
      },
    ],
    models: [
      {
        providerID: "test",
        modelID: "model",
        providerName: "Test provider",
        model: { id: "model", providerID: "test", name: "Initial model", limit: { context: 128_000 } },
      },
      {
        providerID: "test",
        modelID: "next-model",
        providerName: "Test provider",
        model: { id: "next-model", providerID: "test", name: "Selected model", limit: { context: 128_000 } },
      },
    ],
    agents: [],
    providers: [],
    pendingInputs: {},
    notifications: { current: null, queue: [] },
    messages: {
      session: [
        assistantMessage(42_000, () => {
          tokenReads += 1
        }),
      ],
    },
  } as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  let updateParent: (value: string) => void = () => {}
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function Parent() {
    const [value, setValue] = useState("")
    updateParent = setValue
    return (
      <>
        <Text>{value}</Text>
        <PromptModelStatus />
        <StatusLine />
      </>
    )
  }
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStoreContext.Provider value={store}>
        <Parent />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await Bun.sleep(30)
    const initialReads = tokenReads

    updateParent("typing")
    await Bun.sleep(30)
    expect(tokenReads).toBe(initialReads)

    store.setState((current) => ({
      ...current,
      messages: {
        session: [
          assistantMessage(64_000, () => {
            tokenReads += 1
          }),
        ],
      },
    }))
    await Bun.sleep(30)
    expect(tokenReads).toBeGreaterThan(initialReads)
    const redrawAt = chunks.length
    instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await Bun.sleep(30)
    expect(stripAnsi(chunks.slice(redrawAt).join("")).replace(/\s/g, "")).toContain("▓▓▓▓▓░░░░░50%")

    store.setState((current) => ({ ...current, modelID: "test/next-model" }))
    await Bun.sleep(30)
    const modelRedrawAt = chunks.length
    instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await Bun.sleep(30)
    expect(stripAnsi(chunks.slice(modelRedrawAt).join("")).replace(/\s/g, "")).toContain("Selectedmodel")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("child footer follows the official single permission and agent-status row", async () => {
  const store = createStore({
    sessionID: "main", permissionMode: "acceptEdits", sessions: [{ id: "child", parentID: "main", agent: "general" }],
    models: [], providers: [], agents: [], pendingInputs: {}, messages: {}, status: { child: { type: "busy" } },
  } as unknown as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  stdout.on("data", chunk => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
    <StatusLine sessionID="child" backgroundTasks={[{
      type: "local_agent", id: "child", name: "general", description: "Task", status: "running", isBackgrounded: true,
      startTime: 1, queuedCount: 0, toolUseCount: 0,
    }]} />
  </AppStoreContext.Provider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    const output = stripAnsi(chunks.join("")).replace(/\s/g, "")
    expect(output).toContain("accepteditson(shift+tabtocycle)")
    expect(output).toContain("←1agent")
    expect(output).toContain("esctointerrupt")
    expect(output).toContain("↓tomanage")
    expect(output).not.toMatch(/@general|Nomodel|toreturn|0%/)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function assistantMessage(input: number, onRead: () => void) {
  return {
    info: {
      id: `msg_${input}`,
      sessionID: "session",
      role: "assistant",
      parentID: "user",
      providerID: "test",
      modelID: "model",
      mode: "general",
      agent: "general",
      path: { cwd: "D:\\techCode", root: "D:\\techCode" },
      cost: 0,
      tokens: {
        get input() {
          onRead()
          return input
        },
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      time: { created: 1 },
    },
    parts: [],
  } as MessageBundle
}

test.each(["manual", "auto"].flatMap(reason => ["host", "child"].flatMap(scope =>
  [false, true].map(restored => ({ reason, scope, restored })),
)))("context usage respects $reason compaction for $scope, restored=$restored", ({ reason, scope, restored }) => {
  const record: SessionMessage = {
    type: "compaction", id: "compact", reason: reason as "manual" | "auto",
    summary: "summary", recent: JSON.stringify({ format: "session-memory-recent-v1", messages: ["retained".repeat(9000)] }),
    tokenEstimate: { before: 110_000, after: 32_000 }, time: { created: 2 },
  }
  const session = {
    id: scope, slug: scope, projectID: "project", directory: "D:/techCode", title: scope, version: "1",
    time: { created: 1, updated: 2 }, ...(scope === "child" ? { parentID: "host" } : {}),
  }
  const compacted = adaptSessionMessages(restored ? JSON.parse(JSON.stringify([record])) : [record], session)[0]!
  const previous = assistantMessage(103_227, () => {})
  const history = [previous, compacted]
  expect(contextUsageMessage(history)).toBe(compacted)
  expect(compacted.contextTokenEstimate).toEqual({ before: 110_000, after: 32_000 })
  expect(compacted.info.sessionID).toBe(scope)
  expect(compacted.parts[0]).toMatchObject({ type: "compaction", auto: reason === "auto" })
  expect(compacted.contextTokenEstimate?.after).not.toBe(Math.ceil(record.summary.length / 4))
  const next = assistantMessage(25_000, () => {})
  expect(contextUsageMessage([...history, next])).toBe(next)
  const pending = assistantMessage(0, () => {})
  expect(contextUsageMessage([...history, pending])).toBe(compacted)
  const failed = adaptSessionMessages([{
    type: "synthetic", id: "failed", sessionID: scope, text: "Compaction failed: unavailable", time: { created: 4 },
    metadata: { modelVisible: false, compactionFailure: { reason } },
  }], undefined)
  expect(contextUsageMessage([...history, ...failed])).toBe(compacted)
  expect(contextUsageMessage([previous, ...failed])).toBe(previous)
})

test("StatusLine estimates retained context for old compaction records until real usage arrives", async () => {
  const previous = assistantMessage(103_227, () => {})
  const store = createStore({
    sessionID: "session", permissionMode: "default", sessions: [{ id: "session", model: { providerID: "test", id: "model" } }],
    models: [{ providerID: "test", modelID: "model", providerName: "Test", model: {
      id: "model", providerID: "test", name: "Model", limit: { context: 272_000 },
    } }], providers: [], agents: [], pendingInputs: {}, messages: { session: [previous] },
  } as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.resume()
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
    <StatusLine />
  </AppStoreContext.Provider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const frame = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, col) =>
      cellAt(screen, col, row)?.char ?? " ").join("")).join("\n")
  }
  const compacted = adaptSessionMessages([{
    type: "compaction", id: "compact", reason: "manual", summary: "s".repeat(10_370), recent: "r".repeat(75_716),
    tokenEstimate: { before: 110_000, after: 32_000 }, time: { created: 2 },
  }], undefined)[0]!
  try {
    await Bun.sleep(40)
    expect(frame()).toContain("38%")
    store.setState(current => ({ ...current, messages: { ...current.messages, child: [compacted] } }))
    await Bun.sleep(40)
    expect(frame()).toContain("38%")
    store.setState(current => ({ ...current, messages: { ...current.messages, session: [previous, compacted] } }))
    await Bun.sleep(40)
    expect(frame()).toContain("~12%")
    expect(frame()).not.toContain("38%")
    let recentReads = 0
    store.setState(current => ({ ...current, messages: { ...current.messages,
      session: [previous, { ...compacted, contextTokenEstimate: undefined, get contextRecent() {
        recentReads++
        return compacted.contextRecent
      } }],
    } }))
    await Bun.sleep(40)
    expect(frame()).toContain("~8%")
    expect(frame()).not.toMatch(/unknown|38%|0%|~12%/)
    const reads = recentReads
    store.setState(current => ({ ...current, error: "Unrelated UI update" }))
    await Bun.sleep(40)
    expect(recentReads).toBe(reads)
    store.setState(current => ({ ...current, messages: { ...current.messages,
      session: [...current.messages.session!, assistantMessage(54_400, () => {})],
    } }))
    await Bun.sleep(40)
    expect(frame()).toContain("20%")
    expect(frame()).not.toMatch(/unknown|~20%/)
    const cacheCreation = assistantMessage(0, () => {})
    if (cacheCreation.info.role === "assistant") cacheCreation.info.tokens.cache.write = 81_600
    store.setState(current => ({ ...current, messages: { ...current.messages,
      session: [previous, compacted, cacheCreation],
    } }))
    await Bun.sleep(40)
    expect(frame()).toContain("30%")
    expect(frame()).not.toMatch(/unknown|~30%|~12%/)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
