import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { CoordinatorTaskPanel } from "../src-ink/CoordinatorAgentStatus"
import { TuiConfig } from "../src-ink/config"
import { ClaudeTeamsPanel } from "../src-ink/claude-teams-panel"
import { AppStateProvider, AppStoreContext, settleProjectedAssistantMessage, useAppActions, useAppState } from "../src-ink/state"
import type { AppState, MessageBundle } from "../src-ink/state"
import { TeammateViewHeader } from "../src-ink/TeammateViewHeader"
import { createStore } from "../src-ink/store"
import { AsyncAgentDetailDialog } from "../src-ink/tasks/AsyncAgentDetailDialog"
import { BackgroundTasksDialog } from "../src-ink/tasks/BackgroundTasksDialog"
import { BackgroundTaskStatus } from "../src-ink/tasks/BackgroundTaskStatus"
import { BackgroundTaskLine } from "../src-ink/tasks/BackgroundTask"
import { buildTaskViewModel, PANEL_GRACE_MS } from "../src-ink/tasks/model"
import { retainWorkflowRows, WORKFLOW_FOOTER_GRACE_MS } from "../src-ink/workflow/retention"
import type { LocalAgentTask } from "../src-ink/tasks/types"
import { ToolMessage } from "../src-ink/tool-message"
import { UserAgentNotificationMessage } from "../src-claude/components/messages/UserAgentNotificationMessage"
import { BackgroundTask } from "../src-claude/components/tasks/BackgroundTask"
import type { LocalWorkflowTaskState } from "../src-claude/tasks/LocalWorkflowTask/types"
import type { TuiInput } from "../src-ink/types"

test("resume restores ordinary child identities from the durable roster with no launch or child transcript", () => {
  const now = Date.now()
  const state = taskState(now, [], [])
  const member = { parentID: "root", name: "public", agent: "general", background: true, timeCreated: now - 90000, timeUpdated: now }
  state.agentMembers = { root: [
    { ...member, childID: "public", taskID: "new-public-run", description: "Public experiments", state: "running", active: true },
    { ...member, childID: "private", taskID: "private-run", description: "Private experiments", state: "running", active: false },
    { ...member, childID: "reserved", taskID: "reserved-run", description: "Unstarted experiment", state: "preparing", active: false },
    { ...member, childID: "finished", taskID: "finished-run", description: "Finished experiments", state: "settled", outcome: { status: "completed", reason: "done" } },
  ] }
  const agents = buildTaskViewModel(state, now).agents
  expect(agents.map(task => [task.id, task.status])).toEqual([
    ["public", "running"], ["private", "paused"], ["reserved", "paused"], ["finished", "completed"],
  ])
  expect(buildTaskViewModel({ ...state, sessionID: "other" }, now).agents).toEqual([])
  const later = buildTaskViewModel(state, now + PANEL_GRACE_MS + 1)
  expect(later.agents.map(task => task.id)).toEqual(["public", "private", "reserved"])
  expect(later.agentHistory.map(task => task.id)).toEqual(["finished"])
  expect(buildTaskViewModel({ ...state, sessionID: "other" }, now).agentHistory).toEqual([])
})

test.each([
  [undefined, "running"], [0, "0agents"], [1, "1agent"], [2, "2agents"],
] as const)("native workflow task handles agent count %s", async (agentCount, label) => {
  const task: LocalWorkflowTaskState = {
    id: "workflow-starting", type: "local_workflow", status: "running",
    workflowName: "review-ui", workflowFile: "review-ui.js", description: "Review workflow UI",
    agentCount, startTime: 1, outputFile: "", outputOffset: 0, notified: false,
  }
  const output = await renderText(<BackgroundTask task={task} />)
  expect(output).toContain("review-ui")
  expect(output).toContain(label)
  expect(output).not.toContain("undefined")
})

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

test("automatic Team panel renders the English task name instead of its internal Session key", async () => {
  const team = {
    name: "session-ses_example",
    createdAt: 1,
    leadAgentId: "lead",
    leadSessionID: "ses_example",
    members: [
      { agentId: "lead", name: "team-lead", agentType: "general", sessionID: "ses_example",
        cwd: "D:/ts4", joinedAt: 1, status: "active" as const },
      { agentId: "inventory", name: "ts3-inventory", agentType: "explore", sessionID: "ses_inventory",
        cwd: "D:/ts4", joinedAt: 2, status: "active" as const },
    ],
  }
  const output = await renderText(
    <ClaudeTeamsPanel teams={[team]} onDone={() => {}} onOpen={() => {}} onStop={async () => {}} />,
  )

  expect(output).toContain("ts3-inventory")
  expect(output).not.toContain("session-ses_example")
})

test("Team projection hides internal forks, displays roles and honors confirmed stops and clears", () => {
  const now = Date.now()
  const sources = ["side_question", "extract_memories", "session_memory", "auto_dream", "agent:builtin:explore"]
  const children = sources.map((source, i) => session(`ses_child_${i}`, source, "root", now, {
    forkTranscript: { querySource: source },
  }))
  const state = taskState(now, [], children)
  const team = {
    name: "review", leadSessionID: "root", leadAgentId: "lead", createdAt: now,
    members: children.map(child => ({
      name: child.id, agentId: child.id, sessionID: child.id, agentType: "explore",
      cwd: "D:/techCode", joinedAt: now, status: "active",
    })),
  }
  const id = children[4].id
  const view = buildTaskViewModel(state, now, undefined, undefined, undefined, [team])
  expect(view.agents).toHaveLength(1)
  expect(view.agents[0]).toMatchObject({ id, name: "explore", status: "running" })
  expect(view.dialogTasks.filter(task => task.type === "local_agent")).toHaveLength(1)
  expect(buildTaskViewModel(state, now, new Set([id]), undefined, undefined, [team]).agents[0].status).toBe("killed")
  expect(buildTaskViewModel(state, now, undefined, new Set([id]), undefined, [team]).agents).toHaveLength(0)
})

test("terminal Team agents expire after 30 seconds unless another member is active or the row is viewed", () => {
  const now = Date.now()
  const statuses = ["idle", "idle", "stopped"] as const
  const children = statuses.map((_, index) => session(`team-terminal-${index}`, `Terminal ${index}`, "root", now - PANEL_GRACE_MS - 1))
  const state = taskState(now, [], children)
  state.messages[children[1]!.id] = [{
    info: {
      id: "failed-team-message",
      sessionID: children[1]!.id,
      role: "assistant",
      error: { name: "UnknownError", data: { message: "Provider rejected the request" } },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now - PANEL_GRACE_MS - 1, completed: now - PANEL_GRACE_MS - 1 },
    },
    parts: [],
  } as MessageBundle]
  const team = {
    name: "terminal-team", leadSessionID: "root", leadAgentId: "lead", createdAt: now,
    members: children.map((child, index) => ({
      name: `worker-${index}`, agentId: `worker-${index}`, sessionID: child.id, agentType: "explore",
      cwd: "D:/techCode", joinedAt: now - PANEL_GRACE_MS - 1, status: statuses[index]!,
    })),
  }

  expect(buildTaskViewModel(state, now - PANEL_GRACE_MS, undefined, undefined, undefined, [team]).agents.map((task) => task.status))
    .toEqual(["completed", "failed", "killed"])
  expect(buildTaskViewModel(state, now, undefined, undefined, undefined, [team]).agents).toHaveLength(0)
  expect(buildTaskViewModel(state, now, undefined, undefined, children[1]!.id, [team]).agents)
    .toMatchObject([{ id: children[1]!.id, status: "failed", error: "Provider rejected the request" }])

  const activeTeam = {
    ...team,
    members: team.members.map((member, index) => index === 0 ? { ...member, status: "active" as const } : member),
  }
  expect(buildTaskViewModel(state, now, undefined, undefined, undefined, [activeTeam]).agents).toHaveLength(3)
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

test("a persisted Dream cannot remain running after its process-local owner is gone", () => {
  const now = Date.now()
  const dream = session("dream-stale", "auto_dream", "root", now - 20 * 60 * 60 * 1_000, {
    memoryInternal: "dream",
    memoryDream: {
      status: "running",
      sessionsReviewing: 5,
      startTime: now - 20 * 60 * 60 * 1_000,
    },
  })
  const stale = {
    ...taskState(now, [], []),
    dreamSessions: [dream],
    inactiveSessions: { "dream-stale": true },
    status: { "dream-stale": { type: "idle" } },
  } as AppState

  expect(buildTaskViewModel(stale, now).dreams).toEqual([])
  expect(buildTaskViewModel(stale, now, undefined, undefined, "dream-stale").dreams).toMatchObject([
    { id: "dream-stale", status: "killed", endTime: dream.time.updated },
  ])

  const active = {
    ...stale,
    inactiveSessions: {},
    status: { "dream-stale": { type: "busy" } },
  } as AppState
  expect(buildTaskViewModel(active, now).dreams).toMatchObject([{ id: "dream-stale", status: "running" }])
})

test("background Agent model comes from its own latest response or session, not the host selection", () => {
  const now = Date.now()
  const child = { ...session("agent-model", "Model test", "root", now), model: { providerID: "test", id: "grok-4.6" } }
  const state = taskState(now, [taskCall("model", true, child.id, now)], [child])
  expect(buildTaskViewModel(state, now).agents[0]?.model).toBe("grok-4.6")
  state.messages[child.id] = [{ info: { role: "assistant", modelID: "response-model", time: { created: now },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [] } as unknown as MessageBundle]
  expect(buildTaskViewModel(state, now).agents[0]?.model).toBe("response-model")
})

test("running child session remains visible across transient idle until explicit completion", () => {
  const now = Date.now()
  const child = session("agent-starting", "Inspect startup lifecycle", "root", now, {
    forkTranscript: { querySource: "agent:builtin:explore" },
  })
  const state = taskState(now, [], [child])
  state.status[child.id] = { type: "busy" }

  expect(buildTaskViewModel(state, now).agents).toMatchObject([{
    id: child.id,
    name: "explore",
    description: "Inspect startup lifecycle",
    status: "running",
  }])

  state.status[child.id] = { type: "idle" }
  // An unloaded idle session is not proof of a running task after resume.
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)

  state.messages[child.id] = [
    {
      info: {
        id: "agent-starting-result",
        sessionID: child.id,
        role: "assistant",
        finish: "tool-calls",
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, completed: now + 1_000 },
      },
      parts: [
        {
          id: "agent-starting-text",
          sessionID: child.id,
          messageID: "agent-starting-result",
          type: "text",
          text: "Still inspecting",
        },
      ],
    } as MessageBundle,
  ]
  expect(buildTaskViewModel(state, now + 1_000).agents[0]).toMatchObject({
    id: child.id,
    status: "running",
  })

  state.messages[child.id] = [
    {
      info: {
        id: "agent-starting-result",
        sessionID: child.id,
        role: "assistant",
        finish: "stop",
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, completed: now + 1_000 },
      },
      parts: [
        {
          id: "agent-starting-text",
          sessionID: child.id,
          messageID: "agent-starting-result",
          type: "text",
          text: "Done",
        },
      ],
    } as MessageBundle,
  ]
  expect(buildTaskViewModel(state, now + 1_000).agents[0]).toMatchObject({
    id: child.id,
    status: "completed",
    result: "Done",
  })
  expect(buildTaskViewModel(state, now + 1_000 + PANEL_GRACE_MS + 1).agents).toHaveLength(0)
})

test("an owner snapshot excludes three interrupted Tasks while preserving three resumed Agents and old queued input", async () => {
  const now = Date.now()
  const children = Array.from({ length: 6 }, (_, index) => session(
    `agent-${index}`, index < 3 ? `Old task ${index}` : `Resumed task ${index}`, "root", now,
    { forkTranscript: { querySource: "agent:builtin:general" } },
  ))
  const launches = children.map((child) => {
    const launch = taskCall(child.title, true, child.id, now, "running")
    const part = launch.parts[0]!
    if (part.type !== "tool" || part.state.status !== "running") throw new Error("Expected Task launch")
    part.state.metadata = { agentId: child.id, status: "async_launched", taskID: `job-${child.id}` }
    return launch
  })
  const state = taskState(now, launches, children)
  state.dynamicWorkflow = undefined
  state.coordinator = undefined
  state.pendingInputs[children[0]!.id] = [{ id: "old-queued-input", delivery: "queue" }]
  state.inactiveSessions = Object.fromEntries(children.slice(0, 3).map((child) => [child.id, true]))
  children.forEach((child, index) => { state.status[child.id] = { type: index < 3 ? "idle" : "busy" } })

  const tasks = buildTaskViewModel(state, now).agents
  expect(tasks.map((task) => task.id)).toEqual(children.slice(3).map((child) => child.id))
  expect(tasks.every((task) => task.status === "running")).toBe(true)
  expect(state.pendingInputs[children[0]!.id]).toEqual([{ id: "old-queued-input", delivery: "queue" }])
  expect(launches[0]!.parts[0]).toMatchObject({ state: { status: "running" } })
  const text = await renderText(<BackgroundTaskStatus tasks={tasks} selected={false} onOpenDialog={() => {}} />)
  expect(text).toContain("3localagents")
  expect(text).not.toContain("6localagents")
  const retained = buildTaskViewModel(state, now, new Set(), new Set(), children[0]!.id).agents[0]
  expect(retained).toMatchObject({ id: children[0]!.id, status: "paused", queuedCount: 1 })
  expect(retained?.endTime).toBeUndefined()
})

test.each(["busy", "retry", "unverified", "new-activity"] as const)(
  "an interrupted Task stays active when %s supersedes the inactive snapshot",
  (status) => {
    const now = Date.now()
    const child = session("resumed-child", "Resumed task", "root", now)
    const state = taskState(now, [taskCall(child.title, true, child.id, now, "running")], [child])
    state.inactiveSessions = { [child.id]: status !== "new-activity" && status !== "unverified" }
    state.status[child.id] = status === "retry"
      ? { type: "retry", attempt: 1, message: "Retrying", next: now + 1_000 }
      : { type: status === "busy" ? "busy" : "idle" }
    expect(buildTaskViewModel(state, now).agents).toMatchObject([{ id: child.id, status: "running" }])
  },
)

test("an owner snapshot also excludes an unfinished registered child without a Task projection", () => {
  const now = Date.now()
  const child = session("registered-orphan", "Interrupted child", "root", now, {
    forkTranscript: { querySource: "agent:builtin:general" },
  })
  const state = taskState(now, [], [child])
  state.status[child.id] = { type: "idle" }
  state.messages[child.id] = [{
    info: {
      id: "partial-result", sessionID: child.id, role: "assistant", time: { created: now },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  } as unknown as MessageBundle]
  expect(buildTaskViewModel(state, now).agents).toMatchObject([{ id: child.id, status: "running" }])
  state.inactiveSessions = { [child.id]: true }
  expect(buildTaskViewModel(state, now).agents).toEqual([])
  expect(buildTaskViewModel(state, now, new Set(), new Set(), child.id).agents).toMatchObject([
    { id: child.id, status: "paused", endTime: undefined },
  ])
  delete state.messages[child.id]
  expect(buildTaskViewModel(state, now, new Set(), new Set(), child.id).agents).toMatchObject([
    { id: child.id, status: "paused", endTime: undefined },
  ])
  expect(buildTaskViewModel(state, now).agents).toEqual([])
})

test("an owner snapshot preserves completed background Task history before child history loads", () => {
  const now = Date.now()
  const child = session("completed-child", "Completed task", "root", now)
  const state = taskState(now, [taskCall(child.title, true, child.id, now)], [child])
  state.status[child.id] = { type: "idle" }
  state.inactiveSessions = { [child.id]: true }
  expect(state.messages[child.id]).toBeUndefined()
  expect(buildTaskViewModel(state, now).agents).toMatchObject([{ id: child.id, status: "completed" }])
})

test.each(["completed", "failed", "cancelled"])(
  "resume matches a %s task notification by task ID before loading child history",
  (status) => {
    const ended = Date.now() - 120_000
    const child = session("session-child", "Review workspace", "root", ended - 800_000, {
      forkTranscript: { querySource: "agent:builtin:general" },
    })
    const launch = taskCall("Review workspace", true, child.id, ended - 800_000)
    const part = launch.parts[0]!
    if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected completed Task admission")
    part.state.metadata = { status: "async_launched", taskID: "task-review", agentId: child.id }
    const state = taskState(
      ended,
      [
        launch,
        {
          info: { id: "poll", sessionID: "root", role: "assistant", time: { created: ended - 10_000 } },
          parts: [
            {
              id: "poll-part",
              sessionID: "root",
              messageID: "poll",
              type: "tool",
              tool: "TaskOutput",
              callID: "poll-call",
              state: {
                status: "completed",
                input: { task_id: "task-review" },
                output: "",
                title: "TaskOutput",
                metadata: { retrieval_status: "timeout", task: { task_id: "task-review", status: "running" } },
                time: { start: ended - 20_000, end: ended - 10_000 },
              },
            },
          ],
        } as MessageBundle,
        {
          info: { id: "done", sessionID: "root", role: "user", time: { created: ended } },
          parts: [
            {
              id: "done-text",
              sessionID: "root",
              messageID: "done",
              type: "text",
              text: `<task-notification><task-id>task-review</task-id><status>${status}</status><summary>Review finished</summary></task-notification>`,
            },
          ],
        } as MessageBundle,
      ],
      [child],
    )
    state.status[child.id] = { type: "idle" }

    expect(state.messages[child.id]).toBeUndefined()
    const expected = status === "cancelled" ? "killed" : status
    expect(buildTaskViewModel(state, ended + 1).agents).toMatchObject([
      { id: child.id, status: expected, endTime: ended },
    ])
    // Expiry must not recreate a running fallback from the registered session.
    expect(buildTaskViewModel(state, Date.now()).agents).toHaveLength(0)
    expect(buildTaskViewModel(state, Date.now() + 100_000).agents).toHaveLength(0)
    expect(buildTaskViewModel(state, Date.now(), new Set(), new Set(), child.id).agents).toMatchObject([
      { id: child.id, status: expected },
    ])
    state.status[child.id] = { type: "busy" }
    const resumed = buildTaskViewModel(state, Date.now()).agents
    expect(resumed).toMatchObject([{ id: child.id, status: "running", endTime: undefined }])
    expect(resumed[0]?.error).toBeUndefined()
    expect(resumed[0]?.result).toBeUndefined()
    expect(buildTaskViewModel(state, Date.now(), new Set(), new Set([child.id])).agents).toHaveLength(0)
  },
)

test("resume does not infer work from an unloaded historical fork session", () => {
  const now = Date.now()
  const child = session("old-fork", "Old review", "root", now - 3_600_000, {
    forkTranscript: { querySource: "agent:builtin:general" },
  })
  const state = taskState(now, [], [child])
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
  state.status[child.id] = { type: "idle" }
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
  state.status[child.id] = { type: "busy" }
  expect(buildTaskViewModel(state, now).agents).toMatchObject([{ id: child.id, status: "running" }])
})

test.each(["busy", "retry"] as const)("registered nested Agents override previous failures while %s", type => {
  const now = Date.now()
  const parent = session("resume-parent", "Parent", "root", now - 120_000)
  const child = session("resume-child", "Nested child", parent.id, now - 90_000, {
    forkTranscript: { querySource: "agent:builtin:explore" },
  })
  const state = taskState(now, [], [parent, child])
  state.messages[child.id] = [{
    info: {
      id: "earlier-failure", sessionID: child.id, role: "assistant", finish: "stop",
      error: { name: "UnknownError", data: { message: "Earlier failure" } },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now - 90_000, completed: now - 90_000 },
    },
    parts: [{ id: "earlier-result", sessionID: child.id, messageID: "earlier-failure", type: "text", text: "Earlier result" }],
  } as MessageBundle]
  state.status[child.id] = type === "retry"
    ? { type, attempt: 1, message: "Retrying", next: now + 1000 } : { type }
  const task = buildTaskViewModel(state, now).agents.find(agent => agent.id === child.id)
  expect(task).toMatchObject({ id: child.id, status: "running", endTime: undefined })
  expect(task?.error).toBeUndefined()
  expect(task?.result).toBeUndefined()
  expect(buildTaskViewModel(state, now, new Set([child.id])).agents.some(agent => agent.status === "running")).toBe(false)
  expect(buildTaskViewModel(state, now, undefined, new Set([child.id])).agents).toHaveLength(0)
  state.status[child.id] = { type: "idle" }
  expect(buildTaskViewModel(state, now - 90_000).agents).toMatchObject([{ id: child.id, status: "failed", error: "Earlier failure" }])
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
})

test.each(["registered", "projected", "team"])("%s Agent reports the latest completion after an earlier failure", kind => {
  const now = Date.now()
  const child = session("recovered-child", "Recovered child", "root", now - 90_000, {
    forkTranscript: { querySource: "agent:builtin:explore" },
  })
  const state = taskState(now, kind === "projected" ? [taskCall("Recovered child", true, child.id, now - 90_000)] : [], [child])
  const earlier = {
    info: {
      id: "earlier-failure", sessionID: child.id, role: "assistant", finish: "stop",
      error: { name: "UnknownError", data: { message: "Earlier failure" } },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now - 90_000, completed: now - 90_000 },
    }, parts: [],
  } as MessageBundle
  const latest = {
    info: {
      id: "current-success", sessionID: child.id, role: "assistant", finish: "stop",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now - 1000, completed: now },
    },
    parts: [{ id: "current-result", sessionID: child.id, messageID: "current-success", type: "text", text: "Recovered result" }],
  } as MessageBundle
  state.messages[child.id] = [earlier, latest]
  state.status[child.id] = { type: "idle" }
  const teams = kind === "team" ? [{
    name: "recovery-team", leadSessionID: "root", leadAgentId: "lead", createdAt: now,
    members: [{ name: "recovered", agentId: "recovered", sessionID: child.id, agentType: "explore",
      cwd: "D:/techCode", joinedAt: now - 90_000, status: "idle" as const }],
  }] : []
  const task = buildTaskViewModel(state, now, undefined, undefined, undefined, teams).agents.find(agent => agent.id === child.id)
  expect(task).toMatchObject({ id: child.id, status: "completed", result: "Recovered result" })
  expect(task?.error).toBeUndefined()
  Object.assign(latest.info, { error: { name: "UnknownError", data: { message: "Current failure" } } })
  expect(buildTaskViewModel(state, now, undefined, undefined, undefined, teams).agents)
    .toMatchObject([{ id: child.id, status: "failed", error: "Current failure" }])
})

test("resumed nested Agents use their own parent's completion notification", () => {
  const now = Date.now()
  const parent = session("parent-agent", "Parent", "root", now - 600_000)
  const child = session("nested-agent", "Nested review", parent.id, now - 300_000)
  const launch = taskCall("Nested review", true, child.id, now - 300_000)
  launch.info.sessionID = parent.id
  const part = launch.parts[0]!
  if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected Task admission")
  part.state.metadata = { status: "async_launched", taskID: "nested-task", agentId: child.id }
  const state = taskState(now, [], [parent, child])
  state.messages[parent.id] = [launch, {
    info: { id: "nested-done", sessionID: parent.id, role: "user", time: { created: now - 120_000 } },
    parts: [{ id: "nested-text", sessionID: parent.id, messageID: "nested-done", type: "text",
      text: "<task-notification><task-id>nested-task</task-id><status>completed</status><summary>Done</summary></task-notification>" }],
  } as MessageBundle]
  state.status[child.id] = { type: "idle" }
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
  state.status[child.id] = { type: "busy" }
  expect(buildTaskViewModel(state, now).agents).toMatchObject([{ id: child.id, status: "running" }])
})

test("pending parent Task projection does not hide the registered child row", () => {
  const now = Date.now()
  const child = session("agent-pending", "Inspect projection handoff", "root", now, {
    forkTranscript: { querySource: "agent:builtin:explore" },
  })
  const state = taskState(now, [], [child])
  state.status[child.id] = { type: "busy" }
  state.messages.root = [
    {
      info: { id: "parent-pending", sessionID: "root", role: "assistant" },
      parts: [
        {
          id: "parent-pending-task",
          sessionID: "root",
          messageID: "parent-pending",
          type: "tool",
          callID: "pending-call",
          tool: "Task",
          state: {
            status: "pending",
            input: { description: "Inspect projection handoff" },
            raw: "",
          },
        },
      ],
    } as MessageBundle,
  ]

  expect(buildTaskViewModel(state, now).agents).toMatchObject([{
    id: child.id,
    status: "running",
  }])
})

test("Agent elapsed time anchors to child session creation instead of the parent Task completion", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("long child", true, "agent-long", now)],
    [session("agent-long", "Long child", "root", now - 5_000)],
  )

  expect(buildTaskViewModel(state, now).agents[0]?.startTime).toBe(now - 5_000)
})

test("task model projects V2 async Task structured output into the CCB Main and Agent tree", () => {
  const now = Date.now()
  const state = taskState(now, [], [session("agent-v2", "V2 worker", "root", now)])
  state.status["agent-v2"] = { type: "busy" }
  state.messages.root = [
    {
      info: { id: "message-v2", sessionID: "root", role: "assistant" },
      parts: [
        {
          id: "part-v2",
          sessionID: "root",
          messageID: "message-v2",
          type: "tool",
          callID: "call-v2",
          tool: "Task",
          state: {
            status: "completed",
            input: {
              prompt: "Inspect the V2 runner",
              description: "Inspect V2 runner",
              subagent_type: "explore",
              run_in_background: true,
            },
            output: "[]",
            title: "Task",
            metadata: {
              status: "async_launched",
              taskID: "agent-v2",
              agentId: "agent-v2",
              description: "Inspect V2 runner",
              prompt: "Inspect the V2 runner",
              outputFile: "task:agent-v2",
            },
            time: { start: now - 1_000, end: now },
          },
        },
      ],
    } as MessageBundle,
  ]

  expect(buildTaskViewModel(state, now).agents).toMatchObject([
    {
      id: "agent-v2",
      isBackgrounded: true,
      name: "explore",
      description: "Inspect V2 runner",
      prompt: "Inspect the V2 runner",
      status: "running",
    },
  ])
})

test("V2 async Agent stays visible before the child status event and completes when the child result arrives", () => {
  const now = Date.now()
  const state = taskState(now, [], [session("agent-v2", "V2 worker", "root", now)])
  state.messages.root = [
    {
      info: { id: "message-v2", sessionID: "root", role: "assistant" },
      parts: [
        {
          id: "part-v2",
          sessionID: "root",
          messageID: "message-v2",
          type: "tool",
          callID: "call-v2",
          tool: "Task",
          state: {
            status: "completed",
            input: {
              prompt: "Inspect the V2 runner",
              description: "Inspect V2 runner",
              subagent_type: "explore",
              run_in_background: true,
            },
            output: "[]",
            title: "Task",
            metadata: {
              status: "async_launched",
              taskID: "agent-v2",
              agentId: "agent-v2",
            },
            time: { start: now - 1_000, end: now },
          },
        },
      ],
    } as MessageBundle,
  ]

  expect(buildTaskViewModel(state, now).agents[0]?.status).toBe("running")

  state.messages["agent-v2"] = [
    {
      info: {
        id: "agent-v2-result",
        sessionID: "agent-v2",
        role: "assistant",
        finish: "stop",
        tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, completed: now + 1_000 },
      },
      parts: [
        { id: "agent-v2-text", sessionID: "agent-v2", messageID: "agent-v2-result", type: "text", text: "Done" },
      ],
    } as MessageBundle,
  ]

  expect(buildTaskViewModel(state, now + 1_000).agents[0]).toMatchObject({
    status: "completed",
    result: "Done",
  })
})

test("real V2 TaskOutput timeout and not_ready states keep all Agents running with their Task descriptions", async () => {
  const now = Date.now()
  const agents = [
    ["ses_fc927e3b2ffee8d9XZsJiU6r7E", "explore", "审查项目结构与文件组织", "timeout"],
    ["ses_fc927e27fffe6cqClxJgwYEN1E", "general", "审查出题规范与题目内容", "not_ready"],
    ["ses_fc927e0e2ffe3tbvl0ceeCNvxW", "general", "审查代码与配置", "timeout"],
    ["ses_fc927df17ffe0h96cNIfCAw6gw", "general", "审查样例与参考程序", "not_ready"],
    ["ses_fc927ddabffeO7mGcdvU3vmXRJ", "explore", "审查任务状态与交付风险", "timeout"],
  ] as const
  const state = taskState(
    now,
    [],
    agents.map(([id, role, description]) => session(id, description, "root", now, { role })),
  )
  state.messages.root = [
    {
      info: { id: "real-launches", sessionID: "root", role: "assistant" },
      parts: agents.map(([id, role, description], index) => ({
        id: `launch-${id}`,
        sessionID: "root",
        messageID: "real-launches",
        type: "tool" as const,
        callID: `launch-call-${index}`,
        tool: "task",
        state: {
          status: "completed" as const,
          input: {
            description,
            prompt: `只读执行：${description}`,
            subagent_type: role,
            run_in_background: true,
          },
          output: "[]",
          title: "Task",
          metadata: {
            status: "async_launched",
            taskID: id,
            agentId: id,
            description,
            prompt: `只读执行：${description}`,
          },
          time: { start: now - 12_000 + index * 1_000, end: now - 11_900 + index * 1_000 },
        },
      })),
    } as MessageBundle,
    {
      info: { id: "real-task-outputs", sessionID: "root", role: "assistant" },
      parts: agents.map(([id, , description, retrieval], index) => ({
        id: `output-${id}`,
        sessionID: "root",
        messageID: "real-task-outputs",
        type: "tool" as const,
        callID: `output-call-${index}`,
        tool: "TaskOutput",
        state: {
          status: "completed" as const,
          input: { task_id: id, block: retrieval === "timeout", timeout: 30_000 },
          output: "[]",
          title: "TaskOutput",
          metadata: {
            retrieval_status: retrieval,
            task: {
              task_id: id,
              task_type: "local_agent",
              status: "running",
              description,
              output: "",
              prompt: `只读执行：${description}`,
              result: "",
            },
          },
          time: { start: now - 2_000, end: now - 1_000 },
        },
      })),
    } as MessageBundle,
  ]
  agents.forEach(([id, , description]) => {
    state.status[id] = { type: "idle" }
    state.messages[id] = [
      {
        info: {
          id: `partial-${id}`,
          sessionID: id,
          role: "assistant",
          tokens: { input: 1_000, output: 200, reasoning: 50, cache: { read: 0, write: 0 } },
          time: { created: now - 5_000, completed: now - 4_000 },
        },
        parts: [
          {
            id: `partial-text-${id}`,
            sessionID: id,
            messageID: `partial-${id}`,
            type: "text",
            text: `${description}仍在执行`,
          },
        ],
      } as MessageBundle,
    ]
  })

  const tasks = buildTaskViewModel(state, now).agents
  expect(tasks).toHaveLength(5)
  expect(tasks.map((task) => [task.description, task.status, task.result])).toEqual(
    agents.map(([, , description]) => [description, "running", undefined]),
  )
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1).agents).toHaveLength(5)

  const output = await renderText(
    <CoordinatorTaskPanel tasks={tasks} onViewMain={() => {}} onViewAgent={() => {}} />,
  )
  expect(output).toContain("审查项目结构与文件组织")
  expect(output).not.toMatch(/▶|⏸/)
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

test("unsettled V2 placeholder does not reset CCB Agent token progress", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("streaming usage", true, "agent-streaming", now)],
    [session("agent-streaming", "Streaming usage", "root", now)],
  )
  state.messages["agent-streaming"] = [
    assistantUsage("agent-streaming", "settled-one", 100, 40, 10, 900, 0, 1_050),
    assistantUsage("agent-streaming", "projected-two", 0, 0, 0, 0, 0, 0),
  ]

  expect(buildTaskViewModel(state, now).agents[0]?.tokenCount).toBe(1_050)

  state.messages = settleProjectedAssistantMessage(
    state.messages,
    "agent-streaming",
    "usage-projected-two",
    now + 1_000,
    "tool-calls",
    0.01,
    { input: 200, output: 60, reasoning: 20, cache: { read: 1_800, write: 100 } },
    true,
  )

  expect(buildTaskViewModel(state, now + 1_000).agents[0]?.tokenCount).toBe(2_230)
})

test("step settlement replaces the partial output-only Agent token count with complete usage", () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("settled usage", true, "agent-settled", now)],
    [session("agent-settled", "Settled usage", "root", now)],
  )
  state.messages["agent-settled"] = [
    assistantUsage("agent-settled", "live", 0, 158, 23, 0, 0, now),
  ]

  expect(buildTaskViewModel(state, now).agents[0]?.tokenCount).toBe(181)

  state.messages = settleProjectedAssistantMessage(
    state.messages,
    "agent-settled",
    "usage-live",
    now + 1_000,
    "stop",
    0.01,
    { input: 2_600, output: 158, reasoning: 23, cache: { read: 400, write: 0 } },
    true,
    false,
  )

  expect(buildTaskViewModel(state, now + 1_000).agents[0]?.tokenCount).toBe(3_181)
  expect(state.messages["agent-settled"]?.[0]?.info).toMatchObject({
    finish: "stop",
    usageKnown: true,
    costKnown: false,
    cost: 0.01,
    tokens: { input: 2_600, output: 158, reasoning: 23, cache: { read: 400, write: 0 } },
    time: { completed: now + 1_000 },
  })
})

test("task model derives Claude Agent detail data and real queued input count from the child session", async () => {
  const now = Date.now()
  const state = taskState(
    now,
    [taskCall("inspect detail", true, "agent-detail", now - 5_000)],
    [session("agent-detail", "Inspect detail", "root", now)],
  )
  state.pendingInputs = {
    "agent-detail": [
      { id: "queued-one", delivery: "steer" },
      { id: "queued-two", delivery: "queue" },
    ],
  }
  state.messages["agent-detail"] = [
    {
      info: { id: "detail-user", sessionID: "agent-detail", role: "user" },
      parts: [{ id: "detail-prompt", sessionID: "agent-detail", messageID: "detail-user", type: "text", text: "Inspect the real child session" }],
    } as MessageBundle,
    {
      info: {
        id: "detail-assistant",
        sessionID: "agent-detail",
        role: "assistant",
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now - 4_000, completed: now - 1_000 },
      },
      parts: [
        {
          id: "detail-tool",
          sessionID: "agent-detail",
          messageID: "detail-assistant",
          type: "tool",
          callID: "detail-call",
          tool: "write",
          state: {
            status: "completed",
            input: { filePath: "src/report.md", content: "report" },
            output: "Wrote src/report.md",
            title: "Write report",
            metadata: { outputPaths: ["src/report.md"] },
            time: { start: now - 3_000, end: now - 2_000 },
          },
        },
        { id: "detail-result", sessionID: "agent-detail", messageID: "detail-assistant", type: "text", text: "Agent result summary" },
      ],
    } as MessageBundle,
  ]

  const task = buildTaskViewModel(state, now).agents[0]!
  expect(task).toMatchObject({
    prompt: "Inspect the real child session",
    result: "Agent result summary",
    queuedCount: 2,
    toolUseCount: 1,
    files: ["src/report.md"],
  })
  expect(task.recentActivities?.[0]?.label).toContain("Write")

  const detail = await renderText(
    <AsyncAgentDetailDialog agent={task} onDone={() => {}} onBack={() => {}} />,
  )
  expect(detail).toContain("Prompt")
  expect(detail).toContain("Inspecttherealchildsession")
  expect(detail).toContain("Result")
  expect(detail).toContain("Agentresultsummary")
  expect(detail).toContain("Files")
  expect(detail).toContain("src/report.md")

  const store = createStore(state)
  const header = await renderText(
    <AppStoreContext.Provider value={store}>
      <TeammateViewHeader task={task} />
    </AppStoreContext.Provider>,
  )
  expect(header).toContain("Viewing@explore")
  expect(header).toContain("esctoreturn")
  expect(header).toContain("Inspecttherealchildsession")
})

test("CCB async Agent detail shortcuts close, go back, and stop from the focused detail", async () => {
  const task: LocalAgentTask = {
    type: "local_agent",
    id: "detail-shortcuts",
    isBackgrounded: true,
    name: "explore",
    description: "Inspect detail shortcuts",
    status: "running",
    startTime: Date.now() - 5_000,
    tokenCount: 120,
    toolUseCount: 1,
    prompt: "Inspect detail shortcuts",
    queuedCount: 0,
  }
  const cases = [
    { key: "\r", expected: "done" },
    { key: " ", expected: "done" },
    { key: "\u001b[D", expected: "back" },
    { key: "x", expected: "stop" },
    { key: "f", expected: "foreground" },
    { key: "\u001b", expected: "done" },
  ] as const

  for (const item of cases) {
    const calls: string[] = []
    const harness = renderInteractive(
      <AsyncAgentDetailDialog
        agent={task}
        onDone={() => calls.push("done")}
        onBack={() => calls.push("back")}
        onKillAgent={() => calls.push("stop")}
        onForeground={() => calls.push("foreground")}
      />,
    )
    try {
      await Bun.sleep(30)
      harness.stdin.write(item.key)
      await waitFor(() => calls.length > 0)
      expect(calls).toEqual([item.expected])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  }
})

test.each([
  ["paused", "Paused"],
  ["permission", "Waitingforpermission"],
] as const)("CCB %s Agent detail remains stoppable and reports its real state", async (status, label) => {
  const task: LocalAgentTask = {
    type: "local_agent",
    id: `detail-${status}`,
    isBackgrounded: true,
    name: "explore",
    description: "Inspect active detail state",
    status,
    startTime: Date.now() - 5_000,
    toolUseCount: 0,
    queuedCount: 0,
  }
  expect(await renderText(<AsyncAgentDetailDialog agent={task} onDone={() => {}} onKillAgent={() => {}} />))
    .toContain(label)
  const calls: string[] = []
  const harness = renderInteractive(
    <AsyncAgentDetailDialog agent={task} onDone={() => {}} onKillAgent={() => calls.push("stop")} />,
  )
  try {
    await Bun.sleep(30)
    harness.stdin.write("x")
    await waitFor(() => calls.length === 1)
    expect(calls).toEqual(["stop"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB background task list navigation opens the selected Agent and left returns to the list", async () => {
  const tasks = ["first", "second"].map((id): LocalAgentTask => ({
    type: "local_agent",
    id,
    isBackgrounded: true,
    name: "general",
    description: `${id} task`,
    status: "running",
    startTime: Date.now() - (id === "first" ? 1_000 : 2_000),
    toolUseCount: 0,
    queuedCount: 0,
  }))
  const calls: string[] = []
  const harness = renderInteractive(
    <BackgroundTasksDialog
      tasks={tasks}
      onDone={() => calls.push("done")}
      onLoadAgent={(id) => calls.push(`load:${id}`)}
      onStopAgent={(task) => calls.push(`stop:${task.id}`)}
      onStopWorkflow={() => {}}
      onStopDream={() => {}}
      onOpenWorkflow={() => {}}
    />,
  )
  try {
    await Bun.sleep(30)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitFor(() => calls.some((call) => call.startsWith("load:")))
    harness.stdin.write("\u001b[D")
    await Bun.sleep(30)
    harness.stdin.write("x")
    await waitFor(() => calls.some((call) => call.startsWith("stop:")))
    expect(calls).toEqual(["load:second", "stop:second"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent detail releases its loading scope when returning to the list and closing", async () => {
  const tasks = ["first", "second"].map((id): LocalAgentTask => ({
    type: "local_agent",
    id,
    isBackgrounded: true,
    name: "general",
    description: `${id} task`,
    status: "running",
    startTime: id === "first" ? 2 : 1,
    toolUseCount: 0,
    queuedCount: 0,
  }))
  const calls: string[] = []
  const harness = renderInteractive(
    <BackgroundTasksDialog
      tasks={tasks}
      initialDetailTaskID="first"
      onDone={() => calls.push("done")}
      onLoadAgent={(id) => {
        calls.push(`load:${id}`)
        return () => {
          calls.push(`cleanup:${id}`)
        }
      }}
      onStopAgent={() => {}}
      onStopWorkflow={() => {}}
      onStopDream={() => {}}
      onOpenWorkflow={() => {}}
    />,
  )
  try {
    await waitFor(() => calls.length === 1)
    expect(calls).toEqual(["load:first"])
    harness.stdin.write("\u001b[D")
    await waitFor(() => calls.length === 2)
    expect(calls).toEqual(["load:first", "cleanup:first"])
    harness.stdin.write("\r")
    await waitFor(() => calls.length === 3)
    expect(calls).toEqual(["load:first", "cleanup:first", "load:first"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
  expect(calls).toEqual(["load:first", "cleanup:first", "load:first", "cleanup:first"])
})

test("official completed Agent group opens its detail and foreground action", async () => {
  const task: LocalAgentTask = { type: "local_agent", id: "completed-ui", name: "general-purpose", model: "grok-4.6",
    isBackgrounded: true, description: "AGENT_STALL_UI_TEST", status: "completed", startTime: Date.now() - 107_000,
    endTime: Date.now(), tokenCount: 3900, toolUseCount: 0, queuedCount: 0, prompt: "Calculate 100!", result: "4" }
  const calls: string[] = []
  const node = <BackgroundTasksDialog tasks={[task]} onDone={() => calls.push("done")}
    onLoadAgent={(id) => calls.push(`load:${id}`)} onForegroundAgent={(id) => calls.push(`foreground:${id}`)}
    onStopAgent={() => calls.push("stop")} onStopWorkflow={() => {}} onStopDream={() => {}} onOpenWorkflow={() => {}} />
  const output = await renderText(node)
  expect(output).toContain("Background")
  expect(output).toContain("Completed(1)")
  expect(output).toContain("AGENT_STALL_UI_TEST(done)·grok-4.6")
  expect(output).not.toContain("Prompt")
  const detail = await renderText(<AsyncAgentDetailDialog agent={task} onDone={() => {}} onForeground={() => {}} />)
  expect(detail).toContain("3.9ktokens·grok-4.6")
  expect(detail).toContain("ftoforeground")
  const harness = renderInteractive(node)
  try {
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitFor(() => calls.includes(`load:${task.id}`))
    harness.stdin.write("f")
    await waitFor(() => calls.includes(`foreground:${task.id}`))
    expect(calls).toEqual([`load:${task.id}`, `foreground:${task.id}`])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("failed Agents leave the active group and the footer counts only live Agents", async () => {
  const now = Date.now()
  const tasks: LocalAgentTask[] = [
    { type: "local_agent", id: "live", name: "general", isBackgrounded: true, description: "Live review",
      status: "running", startTime: now - 5_000, toolUseCount: 0, queuedCount: 0 },
    { type: "local_agent", id: "failed", name: "explore", isBackgrounded: true, description: "Failed review",
      status: "failed", startTime: now - 10_000, endTime: now, toolUseCount: 0, queuedCount: 0,
      error: "upstream_error: usage window limit reached" },
  ]
  const dialog = await renderText(<BackgroundTasksDialog tasks={tasks} onDone={() => {}}
    onLoadAgent={() => {}} onStopAgent={() => {}} onStopWorkflow={() => {}}
    onStopDream={() => {}} onOpenWorkflow={() => {}} />)
  expect(dialog).toContain("Localagents(1)")
  expect(dialog).toContain("Finished(1)")
  const footer = await renderText(<BackgroundTaskStatus tasks={tasks} selected={false} onOpenDialog={() => {}} />)
  expect(footer).toContain("1localagent")
  expect(footer).not.toContain("2localagents")
})

test("Agent completion regrouping preserves the selected task", async () => {
  const tasks = ["first", "second"].map((id): LocalAgentTask => ({ type: "local_agent", id, name: "general",
    isBackgrounded: true, description: id, status: "running", startTime: id === "first" ? 2 : 1,
    toolUseCount: 0, queuedCount: 0 }))
  const calls: string[] = []
  const panel = (items: LocalAgentTask[]) => <BackgroundTasksDialog tasks={items} onDone={() => {}}
    onLoadAgent={(id) => calls.push(id)} onStopAgent={() => {}} onStopWorkflow={() => {}}
    onStopDream={() => {}} onOpenWorkflow={() => {}} />
  const harness = renderInteractive(panel(tasks))
  try {
    await Bun.sleep(30)
    harness.instance.rerender(
      <KeybindingSetup loadBindings={loadTaskBindings} subscribeToChanges={subscribeToTaskBindings}>
        <ThemeProvider initialState="dark">{panel([{ ...tasks[0]!, status: "completed" }, tasks[1]!])}</ThemeProvider>
      </KeybindingSetup>,
    )
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitFor(() => calls.length > 0)
    expect(calls).toEqual(["first"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("official Agent completion notification shows finished and measured duration, including history", async () => {
  for (const [status, summary, duration, expected] of [
    ["completed", 'Agent "AGENT_STALL_UI_TEST" completed', "107000", 'Agent"AGENT_STALL_UI_TEST"finished·1m47s'],
    ["completed", 'Agent "short" completed', "999", 'Agent"short"finished·0s'],
    ["completed", 'Agent "unknown" completed', "NaN", 'Agent"unknown"finished'],
    ["completed", 'Agent "missing" completed', "", 'Agent"missing"finished'],
    ["failed", 'Agent "failed" failed: request error', "107000", 'Agent"failed"failed:requesterror'],
    ["completed", 'Monitor "watch" stream ended', "107000", 'Monitor"watch"streamended'],
  ]) {
    const output = await renderText(<UserAgentNotificationMessage addMargin={false} param={{ type: "text",
      text: `<task-notification><status>${status}</status><summary>${summary}</summary><usage><duration_ms>${duration}</duration_ms></usage></task-notification>` }} />)
    expect(output).toContain(expected!)
    expect(output).not.toContain("NaN")
    if (status !== "completed" || summary!.startsWith("Monitor")) expect(output).not.toContain("finished")
  }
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

test.each(["job", "session"] as const)("Static planning respects terminal %s state over stale activity", (source) => {
  const now = Date.now()
  const child = session("planning-child", "Plan", "root", now, {
    staticWorkflow: { executionID: "static-planning", role: "architect", status: "completed" },
  })
  const state = taskState(now, [], [child])
  state.coordinator = {
    execution: { id: "static-planning", status: "paused", label: "Review", graphRevision: 0, createdAt: now },
    tasks: [], executions: [],
    jobs: source === "job" ? [{ id: child.id, role: "architect", status: "completed", createdAt: now }] : [],
  }
  for (const activity of [{ type: "busy" }, { type: "retry", attempt: 2, message: "Late retry", next: now + 60_000 }] as const) {
    state.status[child.id] = activity
    expect(buildTaskViewModel(state, now).workflows[0]).toMatchObject({
      status: "paused", summary: "1/1 agents", agentCount: 1,
    })
  }
  if (source === "job") state.coordinator.jobs[0]!.status = "running"
  if (source === "session") child.metadata = { staticWorkflow: { executionID: "static-planning", role: "architect", status: "running" } }
  expect(buildTaskViewModel(state, now).workflows[0]).toMatchObject({ status: "running", summary: "0/1 agents" })
})

test("stopped Static planning freezes elapsed time despite late child status updates", () => {
  const now = Date.now()
  const child = session("planning-child", "Plan", "root", now - 30_000, {
    staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "running" },
  })
  const state = taskState(now, [], [child])
  state.coordinator = {
    execution: { id: "static-planning", status: "cancelled", graphRevision: 0, createdAt: now - 40_000, finishedAt: now },
    tasks: [], executions: [], jobs: [],
  }
  state.status[child.id] = { type: "busy" }
  expect(buildTaskViewModel(state, now).workflowHistory).toMatchObject([{ status: "killed", endTime: now }])
  child.time.updated = now + 60_000
  expect(buildTaskViewModel(state, now + 60_000).workflowHistory).toMatchObject([{ status: "killed", endTime: now }])
  expect(buildTaskViewModel(state, now + 60_000).workflows).toEqual([])
})

test("failed Static planning leaves active tasks and expires from the footer while preserving history", () => {
  const now = Date.now()
  const child = session("planning-child", "Plan", "root", now, {
    staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "running" },
  })
  const state = taskState(now, [], [child])
  state.coordinator = {
    execution: { id: "static-planning", status: "paused", label: "Review", graphRevision: 0, createdAt: now },
    tasks: [], executions: [], jobs: [],
  }
  state.status[child.id] = { type: "busy" }
  const running = buildTaskViewModel(state, now)
  const observed = retainWorkflowRows(running.workflows, running.workflowHistory, new Map(), now, [])
  child.metadata = { staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "failed" } }
  const failed = buildTaskViewModel(state, now + 1)
  expect(state.coordinator.execution?.status).toBe("paused")
  expect(failed.workflows).toEqual([])
  expect(failed.workflowHistory).toMatchObject([{ id: "static-planning", status: "failed", endTime: now }])
  const retained = retainWorkflowRows(failed.workflows, failed.workflowHistory, observed.deadlines, now + 1, [])
  expect(retained.rows).toMatchObject([{ status: "failed" }])
  expect(retainWorkflowRows([], failed.workflowHistory, retained.deadlines, now + WORKFLOW_FOOTER_GRACE_MS + 1, []).rows).toEqual([])
  expect(retainWorkflowRows([], failed.workflowHistory, retained.deadlines, now + WORKFLOW_FOOTER_GRACE_MS + 1, ["static-planning"]).rows).toHaveLength(1)
  expect(failed.workflowHistory).toHaveLength(1)
  child.metadata = { staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "running" } }
  expect(buildTaskViewModel(state, now + 2).workflows).toMatchObject([{ status: "running" }])
})

test("a new planning coordinator supersedes an older failure and stays running after graph publication", () => {
  const now = Date.now()
  const failed = session("old-planner", "Old plan", "root", now - 1, {
    staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "failed" },
  })
  const latest = session("new-planner", "New plan", "root", now, {
    staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "running" },
  })
  const state = taskState(now, [], [latest, failed])
  state.coordinator = {
    execution: { id: "static-planning", status: "paused", graphRevision: 0, createdAt: now - 10 },
    tasks: [], executions: [], jobs: [],
  }
  expect(buildTaskViewModel(state, now).workflows).toMatchObject([{ status: "running" }])
  state.coordinator.execution!.graphRevision = 1
  expect(buildTaskViewModel(state, now).workflows).toMatchObject([{ status: "running" }])
  latest.metadata = { staticWorkflow: { executionID: "static-planning", role: "coordinator", status: "completed" } }
  state.coordinator.jobs = [{ id: "runtime-worker", taskID: "task-1", role: "worker", status: "running" }]
  expect(buildTaskViewModel(state, now).workflows).toMatchObject([{ status: "paused" }])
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
    toolUseCount: 1,
    lastActivity: true,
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
  expect(output).toContain("exploreInspectthetaskboundary")
  expect(output).toContain("2queued")
  expect(output).toContain("xtostop")
})

test("completed coordinator rows show the official elapsed and usage format", async () => {
  const output = await renderText(
    <CoordinatorTaskPanel
      tasks={[
        {
          type: "local_agent",
          id: "agent-done",
          isBackgrounded: true,
          name: "general",
          description: "Task",
          status: "completed",
          startTime: Date.now() - 2_000,
          endTime: Date.now(),
          tokenCount: 11_800,
          toolUseCount: 0,
          lastActivity: false,
          queuedCount: 0,
        },
      ]}
      onViewMain={() => {}}
      onViewAgent={() => {}}
    />,
  )

  expect(output).toContain("generalTask")
  expect(output).toContain("2s·↑11.8ktokens")
  expect(output).not.toMatch(/▶|⏸/)
})

test("TaskOutput renders Claude waiting and expanded result states instead of empty arrays", async () => {
  const now = Date.now()
  const taskID = "ses_team_f4c47092affeYHOq9wxNO8MePD"
  const running = {
    id: "part-task-output-running",
    sessionID: "root",
    messageID: "message-task-output-running",
    type: "tool",
    callID: "call-task-output-running",
    tool: "TaskOutput",
    state: {
      status: "running",
      input: { task_id: taskID, block: true, timeout: 30_000 },
      title: "TaskOutput",
      metadata: {
        type: "waiting_for_task",
        taskDescription: "Inspect V2 runner",
        taskType: "local_agent",
      },
      time: { start: now },
    },
  } as Extract<MessageBundle["parts"][number], { type: "tool" }>
  const completed = {
    ...running,
    id: "part-task-output-completed",
    state: {
      status: "completed",
      input: running.state.input,
      output: "[]",
      title: "TaskOutput",
      metadata: {
        retrieval_status: "success",
        task: {
          task_id: taskID,
          task_type: "local_agent",
          status: "completed",
          description: "Inspect V2 runner",
          prompt: "Inspect the V2 runner",
          result: "Found the V2 runner",
          output: "Found the V2 runner",
        },
      },
      time: { start: now - 1_000, end: now },
    },
  } as Extract<MessageBundle["parts"][number], { type: "tool" }>

  const pending = {
    ...running,
    id: "part-task-output-pending",
    state: {
      status: "pending",
      input: running.state.input,
      raw: "",
    },
  } as Extract<MessageBundle["parts"][number], { type: "tool" }>
  const queued = await renderText(<ToolMessage part={pending} contentExpanded={false} suppressExpandHint={false} />)
  const waiting = await renderText(<ToolMessage part={running} contentExpanded={false} suppressExpandHint={false} />)
  const result = await renderText(<ToolMessage part={completed} contentExpanded={false} suppressExpandHint={false} />)
  expect(queued).toContain("TaskOutput")
  expect(queued).not.toContain(taskID)
  expect(waiting).toContain("TaskOutput(InspectV2runner)")
  expect(waiting).toContain("Waitingfortask(esctogiveadditionalinstructions)")
  expect(waiting).not.toContain(taskID)
  expect(result).toContain("TaskOutput(InspectV2runner)")
  expect(result).toContain("Readoutput(ctrl+otoexpand)")
  expect(result).not.toContain(taskID)
  expect(await renderText(<ToolMessage part={completed} contentExpanded suppressExpandHint={false} />))
    .toContain("FoundtheV2runner")
})

test("Agent messaging tool headings hide internal IDs and show readable summaries", async () => {
  const taskID = "ses_team_f4c47092affeYHOq9wxNO8MePD"
  const part = (tool: "SendMessage" | "TaskStop", input: Record<string, unknown>) => ({
    id: `part-${tool}`,
    sessionID: "root",
    messageID: `message-${tool}`,
    type: "tool" as const,
    callID: `call-${tool}`,
    tool,
    state: { status: "pending" as const, input, raw: "" },
  }) as Extract<MessageBundle["parts"][number], { type: "tool" }>

  const message = await renderText(<ToolMessage
    part={part("SendMessage", { to: taskID, summary: "Review TS3 structure", message: "Inspect the files" })}
    contentExpanded={false}
    suppressExpandHint={false}
  />)
  const stop = await renderText(<ToolMessage
    part={part("TaskStop", { task_id: taskID })}
    contentExpanded={false}
    suppressExpandHint={false}
  />)

  expect(message).toContain("SendMessage(ReviewTS3structure)")
  expect(message).not.toContain(taskID)
  expect(message).not.toContain("Inspectthefiles")
  expect(stop).toContain("TaskStop")
  expect(stop).not.toContain(taskID)
})

test("explicit child steer keeps the host session and does not inject its permission prompt", async () => {
  const root = fullSession("root", "Root")
  const child = fullSession("child", "@explore subagent", "root", "explore")
  const requests: Request[] = []
  let send: ((text: string, targetSessionID?: string) => Promise<void>) | undefined
  let state: AppState | undefined
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: root.id, auto: true },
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
      if (url.pathname === `/api/session/${child.id}/prompt` && value.method === "POST") {
        const body = await value.clone().json()
        return Response.json({
          data: {
            admittedSeq: 1,
            id: body.id,
            sessionID: child.id,
            prompt: body.prompt,
            delivery: body.delivery,
            timeCreated: Date.now(),
          },
        })
      }
      if (url.pathname === `/session/${root.id}` && value.method === "PATCH") return Response.json(root)
      if (url.pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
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
        (request) => new URL(request.url).pathname === `/api/session/${child.id}/prompt` && request.method === "POST",
      ),
    )

    expect(state?.sessionID).toBe(root.id)
    expect(state?.permissionMode).toBe("auto")
    expect(state?.sessions.find((session) => session.id === child.id)?.agent).toBe("explore")
    expect(
      requests.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}` && request.method === "PATCH",
      ),
    ).toBe(false)
    const prompt = requests.find(
      (request) => new URL(request.url).pathname === `/api/session/${child.id}/prompt` && request.method === "POST",
    )
    const body = await prompt?.json()
    expect(body).toEqual({
      id: expect.any(String),
      delivery: "steer",
      prompt: { text: "STEER_CHILD", execution: { interactive: true } },
    })
    expect(
      requests.filter(
        (request) => request.method === "POST" && new URL(request.url).pathname.endsWith("/prompt"),
      ),
    ).toEqual([prompt!])
    expect(requests.filter((request) => new URL(request.url).pathname.endsWith("/runtime/open"))
      .map((request) => new URL(request.url).pathname)).toEqual(["/api/session/root/runtime/open"])
    expect(
      requests.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "POST",
      ),
    ).toBe(false)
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
    liveActivity: {},
    pendingInputs: {},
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
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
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

function renderInteractive(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  return {
    stdin,
    instance: renderSync(
      <KeybindingSetup loadBindings={loadTaskBindings} subscribeToChanges={subscribeToTaskBindings}>
        <ThemeProvider initialState="dark">{node}</ThemeProvider>
      </KeybindingSetup>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    ),
  }
}

const loadTaskBindings = () => ({
  bindings: parseBindings([
    {
      context: "Confirmation",
      bindings: {
        up: "confirm:previous",
        down: "confirm:next",
        enter: "confirm:yes",
        escape: "confirm:no",
      },
    },
  ]),
  warnings: [],
})

const subscribeToTaskBindings = () => () => {}

async function waitFor(check: () => boolean, timeoutMs = 4_000) {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}
