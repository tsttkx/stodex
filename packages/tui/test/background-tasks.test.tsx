import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { CoordinatorTaskPanel } from "../src-ink/CoordinatorAgentStatus"
import { TuiConfig } from "../src-ink/config"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import type { AppState, MessageBundle } from "../src-ink/state"
import { BackgroundTaskStatus } from "../src-ink/tasks/BackgroundTaskStatus"
import { BackgroundTaskLine } from "../src-ink/tasks/BackgroundTask"
import { buildTaskViewModel, PANEL_GRACE_MS } from "../src-ink/tasks/model"
import type { LocalAgentTask } from "../src-ink/tasks/types"
import type { TuiInput } from "../src-ink/types"

test("task model admits running foreground and background Agents while excluding workflow sessions", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [
      taskCall("background", true, "agent-background", now),
      taskCall("foreground", false, "agent-foreground", now, "running"),
      taskCall("dynamic child", true, "agent-dynamic", now),
    ],
    [
      session("agent-background", "Background worker", "root", now),
      session("agent-foreground", "Foreground worker", "root", now),
      session("agent-dynamic", "Workflow worker", "root", now, { dynamicWorkflow: { workflowID: "run-active" } }),
    ],
  )

  const view = buildTaskViewModel(state, now)

  expect(view.agents.map((task) => [task.id, task.isBackgrounded])).toEqual([
    ["agent-background", true],
    ["agent-foreground", false],
  ])
  expect(view.workflows.map((task) => task.id)).toEqual(["static-active", "run-active"])
  expect(view.dialogTasks.map((task) => task.id)).toEqual(["agent-background", "static-active", "run-active"])
})

test("completed foreground Agents leave the CCB coordinator panel immediately", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("foreground", false, "agent-foreground", now)],
    [session("agent-foreground", "Foreground worker", "root", now)],
  )

  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
})

test("task model uses the CCB latest-input plus cumulative-output token count", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("background", true, "agent-background", now, "running")],
    [session("agent-background", "Background worker", "root", now)],
  )
  state.messages["agent-background"] = [
    assistantUsage("agent-background", "one", 100, 40, 10, 900, 0, 1_050),
    assistantUsage("agent-background", "two", 200, 60, 20, 1_800, 100, 2_180),
  ]

  expect(buildTaskViewModel(state, now).agents[0]?.tokenCount).toBe(2_230)
})

test("Static Workflow task counts real Agents instead of planned tasks and marks paused state", async () => {
  const now = Date.now()
  const state = taskState(now, [], [])
  state.coordinator = {
    execution: { id: "static-paused", status: "paused", label: "省选出题", createdAt: now - 5_000 },
    tasks: Array.from({ length: 27 }, (_, index) => ({
      id: `task-${index}`,
      title: `Planned task ${index}`,
      status: "pending",
      stateKind: "waiting",
      retryCount: 0,
      reviewEscalated: false,
      dependencies: [],
    })),
    jobs: [],
    executions: [],
  }

  const workflow = buildTaskViewModel(state, now).workflows[0]!
  const output = await renderText(<BackgroundTaskLine task={workflow} />)

  expect(workflow.agentCount).toBe(0)
  expect(workflow.summary).toBe("0/0 agents")
  expect(output).toContain("Ⅱpaused·0agents")
  expect(output).not.toContain("27agents")
})

test("completed agent rows retain for 30 seconds, stay while viewed, and can be dismissed", () => {
  const now = Date.now()
  const recent = taskState(
    now,
    [taskCall("recent", true, "agent-recent", now - PANEL_GRACE_MS)],
    [session("agent-recent", "Recent worker", "root", now - PANEL_GRACE_MS)],
  )
  const expired = taskState(
    now,
    [taskCall("expired", true, "agent-expired", now - PANEL_GRACE_MS - 1)],
    [session("agent-expired", "Expired worker", "root", now - PANEL_GRACE_MS - 1)],
  )

  expect(buildTaskViewModel(recent, now).agents).toHaveLength(1)
  expect(buildTaskViewModel(expired, now).agents).toHaveLength(0)
  expect(buildTaskViewModel(expired, now, new Set(), new Set(), "agent-expired").agents).toHaveLength(1)
  expect(buildTaskViewModel(recent, now, new Set(), new Set(["agent-recent"])).agents).toHaveLength(0)
})

test("CCB coordinator rows and background pill preserve labels and selection hints", async () => {
  const agentTask: LocalAgentTask = {
    type: "local_agent",
    id: "agent-one",
    isBackgrounded: true,
    name: "explore",
    description: "Inspect the task boundary",
    status: "running",
    startTime: Date.now() - 5_000,
    tokenCount: 1_250,
    queuedCount: 2,
  }
  const output = await renderText(
    <>
      <BackgroundTaskStatus tasks={[agentTask]} selected={false} onOpenDialog={() => {}} />
      <CoordinatorTaskPanel tasks={[agentTask]} selectedIndex={1} onViewMain={() => {}} onViewAgent={() => {}} />
    </>,
  )

  expect(output).toContain("1localagent")
  expect(output).toContain("main")
  expect(output).toContain("explore:Inspectthetaskboundary")
  expect(output).toContain("2queued")
  expect(output).toContain("xtostop")
})

test("explicit child steer keeps the host session and does not inject its permission prompt", async () => {
  const root = fullSession("root", "Root")
  const child = fullSession("child", "@explore subagent", "root", "explore")
  const requests: Request[] = []
  let send: ((text: string, targetSessionID?: string) => Promise<void>) | undefined
  let state: AppState | undefined
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: root.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      requests.push(value.clone())
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") {
        return Response.json({
          providers: [
            {
              id: "test",
              name: "Test provider",
              source: "custom",
              env: [],
              options: {},
              models: {
                model: {
                  id: "model",
                  providerID: "test",
                  name: "Test model",
                  limit: { context: 128_000, output: 8_192 },
                },
              },
            },
          ],
          default: {},
        })
      }
      if (url.pathname === "/agent") {
        return Response.json([
          { name: "general", mode: "all", native: true, permission: [], options: {} },
          { name: "explore", mode: "subagent", native: true, permission: [], options: {} },
        ])
      }
      if (url.pathname === "/session") return Response.json([root, child])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${root.id}/message` || url.pathname === `/session/${root.id}/todo`) {
        return Response.json([])
      }
      if (url.pathname === `/session/${child.id}/message` && value.method === "POST") return Response.json({})
      if (url.pathname === `/session/${root.id}` && value.method === "PATCH") return Response.json(root)
      if (url.pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.on("data", () => {})

  function Probe() {
    const actions = useAppActions()
    state = useAppState((current) => current)
    send = actions.send
    return <Text>{state.loading ? "loading" : "ready"}</Text>
  }

  const instance = renderSync(
    <AppStateProvider input={input}>
      <Probe />
    </AppStateProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await waitFor(() => state?.loading === false && Boolean(send))
    await send?.("STEER_CHILD", child.id)
    await waitFor(() =>
      requests.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "POST",
      ),
    )

    expect(state?.sessionID).toBe(root.id)
    expect(
      requests.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}` && request.method === "PATCH",
      ),
    ).toBe(false)
    const prompt = requests.find(
      (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "POST",
    )
    const body = await prompt?.json()
    expect(body).toMatchObject({
      agent: "explore",
      parts: [{ text: "STEER_CHILD" }],
    })
    expect(body?.system).toBeUndefined()
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function taskState(now: number, calls: MessageBundle[], children: Array<Record<string, unknown>>) {
  return {
    loading: false,
    commandsLoading: false,
    sessionID: "root",
    permissionMode: "default",
    sessions: [session("root", "Root", undefined, now), ...children],
    messages: {
      root: calls,
      "agent-background": [],
      "agent-foreground": [],
      "agent-dynamic": [],
      "agent-recent": [],
      "agent-expired": [],
    },
    todos: {},
    status: {},
    providers: [],
    models: [],
    agents: [],
    commands: [],
    permissions: [],
    questions: [],
    coordinator: {
      execution: { id: "static-active", status: "active", label: "code-review", createdAt: now },
      tasks: [],
      jobs: [],
    },
    dynamicWorkflow: {
      named: [],
      runs: [
        {
          runId: "run-active",
          workflowName: "deep-research",
          status: "running",
          phases: [],
          declaredPhases: [],
          currentPhase: null,
          agents: [{ id: 1, status: "running", sessionId: "agent-dynamic" }],
          agentCount: 1,
          startedAt: now,
          updatedAt: now,
        },
      ],
    },
  } as AppState
}

function taskCall(
  description: string,
  background: boolean,
  sessionID: string,
  timestamp: number,
  status: "running" | "completed" = "completed",
) {
  return {
    info: { id: `message-${sessionID}`, sessionID: "root", role: "assistant" },
    parts: [
      {
        id: `part-${sessionID}`,
        sessionID: "root",
        messageID: `message-${sessionID}`,
        type: "tool",
        callID: `call-${sessionID}`,
        tool: "Task",
        state: {
          status,
          input: { subagent_type: "explore", description },
          output: "",
          title: description,
          metadata: { background, sessionId: sessionID },
          time: { start: timestamp, end: timestamp },
        },
      },
    ],
  } as MessageBundle
}

function session(
  id: string,
  title: string,
  parentID: string | undefined,
  updated: number,
  metadata?: Record<string, unknown>,
) {
  return {
    id,
    title,
    parentID,
    agent: "explore",
    metadata,
    time: { created: updated, updated },
  }
}

function assistantUsage(
  sessionID: string,
  suffix: string,
  input: number,
  output: number,
  reasoning: number,
  cacheRead: number,
  cacheWrite: number,
  total: number,
) {
  return {
    info: {
      id: "usage-" + suffix,
      sessionID,
      role: "assistant",
      tokens: { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite }, total },
      time: { created: 1 },
    },
    parts: [],
  } as MessageBundle
}

function fullSession(id: string, title: string, parentID?: string, agent = "general") {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    parentID,
    title,
    agent,
    model: { providerID: "test", id: "model" },
    version: "1",
    time: { created: 1, updated: 1 },
  }
}

async function renderText(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    return stripAnsi(chunks.join("")).replace(/\s/g, "")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4_000) {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}
