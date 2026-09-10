import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import stripAnsi from "strip-ansi"
import { StatusLine } from "../src-ink/app"
import { AppStoreContext } from "../src-ink/state"
import type { AppState, MessageBundle } from "../src-ink/state"
import { createStore } from "../src-ink/store"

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
