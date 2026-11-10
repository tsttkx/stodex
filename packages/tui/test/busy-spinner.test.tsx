import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import figures from "figures"
import { BusySpinner } from "../src-ink/busy-spinner"
import { TeammateSpinnerTree } from "../src-ink/spinner/TeammateSpinnerTree"
import { AppStoreContext, useAppState } from "../src-ink/state"
import type { AppState, MessageBundle, SpinnerMode } from "../src-ink/state"
import { cellAt } from "../../ink/src/core/screen"
import { createStore } from "../src-ink/store"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test.each(["waiting", "duration"])("thinking status expires across intermediate mode changes (%s)", async stage => {
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  const store = createStore({ sessionID: "first", messages: {}, todos: {}, status: {} } as AppState)
  const started = { current: Date.now() }
  const view = (mode: SpinnerMode, sessionID = "first") => (
    <ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
      <BusySpinner mode={mode} sessionID={sessionID} showTodos={false} loadingStartTimeRef={started} />
    </AppStoreContext.Provider></ThemeProvider>
  )
  const instance = renderSync(view("thinking"), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const frame = () => {
    const screen = instances.get(stdout)?.frontFrame.screen
    return screen ? Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("")).join("\n") : ""
  }
  try {
    await Bun.sleep(stage === "waiting" ? 120 : 2200)
    expect(frame()).toContain("thinking")
    instance.rerender(view("responding"))
    await Bun.sleep(120)
    if (stage === "duration") expect(frame()).toContain("thought for")
    instance.rerender(view("tool-use"))
    await Bun.sleep(stage === "waiting" ? 2200 : 120)
    expect(frame()).toContain("thought for")
    expect(frame()).not.toContain("thinking")
    await Bun.sleep(2200)
    expect(frame()).not.toContain("thought for")
    expect(frame()).not.toContain("thinking")
  } finally { instance.unmount(); instance.cleanup() }
})

test("switching sessions clears the previous session's thinking presentation", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  const store = createStore({ sessionID: "first", messages: {}, todos: {}, status: {} } as AppState)
  const started = { current: Date.now() }
  const view = (mode: SpinnerMode, sessionID: string) => (
    <ThemeProvider initialState="dark"><AppStoreContext.Provider value={store}>
      <BusySpinner mode={mode} sessionID={sessionID} showTodos={false} loadingStartTimeRef={started} />
    </AppStoreContext.Provider></ThemeProvider>
  )
  const instance = renderSync(view("thinking", "first"), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const frame = () => {
    const screen = instances.get(stdout)?.frontFrame.screen
    return screen ? Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("")).join("\n") : ""
  }
  try {
    await Bun.sleep(120)
    expect(frame()).toContain("thinking")
    instance.rerender(view("responding", "second"))
    await Bun.sleep(120)
    expect(frame()).not.toContain("thinking")
    await Bun.sleep(2200)
    expect(frame()).not.toContain("thought for")
    instance.rerender(view("thinking", "second"))
    await Bun.sleep(120)
    expect(frame()).toContain("thinking")
  } finally { instance.unmount(); instance.cleanup() }
})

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
        <ClaudeAppStateProvider>
          <BusySpinner mode="tool-use" showTodos loadingStartTimeRef={{ current: Date.now() }} />
        </ClaudeAppStateProvider>
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    const output = stripAnsi(chunks.join("")).replace(/\s/g, "")
    expect(output).toContain("Implementbatchrename")
    expect(output).toContain(`${figures.tick}DesignCLIarguments`.replace(/\s/g, ""))
    expect(output).toContain(`${figures.squareSmall}Adddry-runsafety`.replace(/\s/g, ""))
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("busy token estimate follows CCB current-turn output boundaries", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const messages = [
    { info: { role: "user" }, parts: [{ type: "text", text: "previous" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "z".repeat(400) }] },
    { info: { role: "user" }, parts: [{ type: "text", text: "run" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "a".repeat(400) }] },
    {
      info: { role: "assistant" },
      parts: [
        { type: "reasoning", text: "b".repeat(400) },
        {
          type: "tool",
          state: {
            status: "completed",
            input: { command: "c".repeat(400) },
            output: "ignored tool output".repeat(400),
          },
        },
      ],
    },
  ] as MessageBundle[]
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": messages },
    todos: {},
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
        <BusySpinner mode="responding" showTodos={false} loadingStartTimeRef={{ current: Date.now() }} />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    expect(stripAnsi(chunks.join("")).replace(/\s/g, "")).toContain("↓304tokens")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("active tools do not replace the Claude Code spinner verb", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const messages = [{
    info: { role: "assistant" },
    parts: [{
      type: "tool",
      tool: "Read",
      state: { status: "running", input: { filePath: "package.json" } },
    }],
  }] as MessageBundle[]
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": messages },
    todos: {},
    status: { "session-1": { type: "busy" } },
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
        <BusySpinner mode="tool-use" showTodos={false} loadingStartTimeRef={{ current: Date.now() }} />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    const output = stripAnsi(chunks.join("")).replace(/\s/g, "")
    expect(output).not.toContain("readingRead")
    expect(output).not.toContain("usingRead")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test.each([60_000, 0, -20_000])("provider retry displays a countdown only while waiting (delayMs=%s)", async delayMs => {
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const startedAt = Date.now()
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": [] },
    todos: {},
    status: { "session-1": { type: "retry" } },
    liveActivity: {
      "session-1": {
        mode: "requesting",
        startedAt,
        responseLengthRef: { current: 0 },
        fragmentLengths: new Map(),
        activeTools: new Map(),
        retry: {
          attempt: 4,
          maxRetries: 10,
          delayMs,
          startedAt,
          error: "Provider request failed with HTTP 503",
        },
      },
    },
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
        <BusySpinner mode="requesting" showTodos={false} loadingStartTimeRef={{ current: startedAt }} />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    const output = stripAnsi(chunks.join("")).replace(/\s/g, "")
    expect(output).toContain(delayMs > 0 ? "Retryingin60seconds…(attempt4/10)" : "Retrying…(attempt4/10)")
    expect(output).not.toContain("Retryingin0seconds")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("live V2 activity renders thinking and preserves the finished thought duration", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const activity = {
    mode: "thinking" as const,
    startedAt: Date.now(),
    responseLengthRef: { current: 0 },
    fragmentLengths: new Map<string, number>(),
    activeTools: new Map<string, string>(),
  }
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": [] },
    todos: {},
    status: { "session-1": { type: "busy" } },
    liveActivity: { "session-1": activity },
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
        <LiveSpinner startedAt={activity.startedAt} />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    expect(stripAnsi(chunks.join("")).replace(/\s/g, "")).toContain("thinking")
    activity.responseLengthRef.current = 400
    store.setState((current) => ({
      ...current,
      liveActivity: { "session-1": { ...activity, mode: "responding" } },
    }))
    await Bun.sleep(2_100)
    const redrawAt = chunks.length
    instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await Bun.sleep(20)
    expect(stripAnsi(chunks.slice(redrawAt).join("")).replace(/\s/g, "")).toContain("thoughtfor")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("leader spinner stays visible with running Agents and never renders invalid duration", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "session-1",
    sessions: [],
    messages: { "session-1": [] },
    todos: {},
    status: { "session-1": { type: "idle" } },
    liveActivity: {},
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
        <BusySpinner
          mode="requesting"
          showTodos={false}
          loadingStartTimeRef={{ current: Number.NaN }}
          showTeammateTree
          teammateTasks={[{
            type: "local_agent",
            id: "child",
            isBackgrounded: true,
            name: "general",
            description: "Inspect project",
            status: "running",
            startTime: Date.now() - 5_000,
            tokenCount: 1_200,
            toolUseCount: 1,
            queuedCount: 0,
          }]}
        />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    const output = stripAnsi(chunks.join(""))
    expect(output.replace(/\s/g, "")).toContain("Waitingfor1backgroundagenttofinish")
    expect(output.replace(/\s/g, "")).toContain("team-lead")
    expect(output.replace(/\s/g, "")).toContain("@general")
    expect(output.replace(/\s/g, "")).toContain("1.2ktokens")
    expect(output).not.toContain("NaN")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("CCB teammate tree exposes the selectable hide row and preserves narrow-terminal activity", async () => {
  const task = {
    type: "local_agent" as const,
    id: "child",
    isBackgrounded: true,
    name: "general",
    description: "Inspect the narrow terminal boundary",
    status: "running" as const,
    startTime: Date.now() - 5_000,
    tokenCount: 1_200,
    toolUseCount: 1,
    queuedCount: 0,
  }
  const selected = await renderSpinnerTree(
    <TeammateSpinnerTree tasks={[task]} selectedIndex={1} isInSelectionMode />,
    100,
  )
  expect(selected.replace(/\s/g, "")).toContain(`${figures.pointer}╘═hide·entertocollapse`)

  const narrow = await renderSpinnerTree(<TeammateSpinnerTree tasks={[task]} />, 50)
  expect(narrow.replace(/\s/g, "")).toContain("Inspectthenarrowterminalboundary")
  expect(narrow).not.toContain("@general")
})

test("foregrounded Agent spinner uses the CCB interrupt status instead of leader token status", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const store = createStore({
    loading: false,
    commandsLoading: false,
    sessionID: "leader",
    sessions: [],
    messages: { leader: [], child: [] },
    todos: {},
    status: { leader: { type: "idle" }, child: { type: "busy" } },
    liveActivity: {
      child: {
        mode: "responding",
        startedAt: Date.now() - 5_000,
        responseLengthRef: { current: 4_000 },
        fragmentLengths: new Map(),
        activeTools: new Map(),
      },
    },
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
        <BusySpinner
          mode="responding"
          showTodos={false}
          loadingStartTimeRef={{ current: Date.now() - 5_000 }}
          sessionID="child"
          viewingAgentTaskID="child"
          showTeammateTree
          teammateTasks={[{
            type: "local_agent",
            id: "child",
            isBackgrounded: true,
            name: "general",
            description: "Inspect foreground status",
            status: "running",
            startTime: Date.now() - 5_000,
            tokenCount: 1_200,
            toolUseCount: 1,
            queuedCount: 0,
          }]}
        />
      </AppStoreContext.Provider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await Bun.sleep(120)
    expect(stripAnsi(chunks.join("")).replace(/\s/g, "")).toContain("(esctointerruptgeneral)")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function LiveSpinner({ startedAt }: { startedAt: number }) {
  const mode = useAppState((state) => state.liveActivity?.[state.sessionID ?? ""]?.mode ?? "requesting")
  return <BusySpinner mode={mode} showTodos={false} loadingStartTimeRef={{ current: startedAt }} />
}

async function renderSpinnerTree(node: React.ReactNode, columns: number) {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 30, isTTY: true })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(50)
    return stripAnsi(chunks.join(""))
  } finally {
    instance.unmount()
    instance.cleanup()
  }
}
