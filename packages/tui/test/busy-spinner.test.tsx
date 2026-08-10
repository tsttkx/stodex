import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { BusySpinner } from "../src-ink/busy-spinner"
import { AppStoreContext } from "../src-ink/state"
import type { AppState, MessageBundle } from "../src-ink/state"
import { createStore } from "../src-ink/store"

test("busy progress uses the CCB TaskUpdate line and todo checklist", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const messages = [{
    info: { role: "assistant" },
    parts: [{
      id: "tool-1",
      sessionID: "session-1",
      messageID: "message-1",
      type: "tool",
      callID: "call-1",
      tool: "todowrite",
      state: { status: "running", input: {}, time: { start: Date.now() } },
    }],
  }] as MessageBundle[]
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": messages },
    todos: {
      "session-1": [
        { content: "Design CLI arguments", status: "completed", priority: "high" },
        { content: "Implement batch rename", status: "in_progress", priority: "high" },
        { content: "Add dry-run safety", status: "pending", priority: "medium" },
      ],
    },
    status: {},
    providers: [],
    models: [],
    agents: [],
    commands: [],
    permissions: [],
    questions: [],
  } as AppState)
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStoreContext.Provider value={store}>
        <BusySpinner mode="tool-use" showTodos loadingStartTimeRef={{ current: Date.now() }} />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    const output = stripAnsi(chunks.join("")).replace(/\s/g, "")
    expect(output).toContain("Implementbatchrename")
    expect(output).toContain("writingTaskUpdate")
    expect(output).toContain("☒DesignCLIarguments")
    expect(output).toContain("☐Adddry-runsafety")
    expect(output).toContain("ctrl+ttohidetodos")
    expect(output).toContain("esctointerrupt)")
    expect(output.indexOf("ctrl+ttohidetodos")).toBeLessThan(output.indexOf("esctointerrupt)"))
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
