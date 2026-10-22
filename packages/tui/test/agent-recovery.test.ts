import { expect, test } from "bun:test"
import type { AppState, MessageBundle } from "../src-ink/state"
import { buildTaskViewModel, PANEL_GRACE_MS } from "../src-ink/tasks/model"

const old = 600_000
const resumed = 800_000
const now = 1_000_000
const sources = ["notification", "output", "both"] as const
const outcomes = ["completed", "failed", "killed"] as const

test.each(sources.flatMap(source => outcomes.flatMap(status => ["loaded", "stale", "unloaded"].map(history => ({
  source, status, history,
})))))("Agent recovery chooses the current run: $source / $status / $history", ({ source, status, history }) => {
  const state = recoveryState(source)
  state.messages.child = history === "loaded"
    ? [reply("old-reply", old, "failed"), reply("new-reply", now - 10, status === "failed" ? "failed" : "completed")]
    : history === "stale" ? [reply("old-reply", old, "failed")] : []
  state.messages.root.push(notification("new-task", status, now))
  // A late old report is deliberately appended after the new completion.
  state.messages.root.push(notification("old-task", "failed", now + 1))
  for (const type of ["busy", "retry"] as const) {
    state.status.child = type === "busy" ? { type } : { type, attempt: 1, next: now + 100, message: "Retry" }
    expect(agent(state)).toMatchObject({ status: "running", endTime: undefined })
    expect(agent(state)?.error).toBeUndefined()
    expect(agent(state)?.result).toBeUndefined()
  }
  state.status.child = { type: "idle" }
  expect(agent(state)).toMatchObject({ status, result: `new-task ${status} <result> & detail`, endTime: now })
  expect(agent(state)?.error).toBe(status === "failed" ? "new-task failed" : undefined)
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS).agents).toHaveLength(1)
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1).agents).toHaveLength(0)
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1, undefined, undefined, "child").agents).toHaveLength(1)
})

test.each(sources)("Agent recovery accepts child completion before its new report: %s", source => {
  const state = recoveryState(source)
  state.messages.child.push(reply("new-reply", now, "completed"))
  expect(agent(state)).toMatchObject({ status: "completed", result: "new-reply completed", endTime: now })
  expect(agent(state)?.error).toBeUndefined()
  state.messages.child.push(reply("newer-reply", now + 1, "failed"))
  expect(agent(state)).toMatchObject({ status: "failed", error: "newer-reply failed", endTime: now + 1 })
})

test.each(["loaded", "unloaded"])("Agent recovery accepts a current TaskOutput with %s child history", history => {
  const state = recoveryState("both")
  state.messages.child = history === "loaded" ? [reply("old-reply", old, "failed")] : []
  state.messages.root.push(output("new-task", "completed", now))
  state.messages.root.push(output("old-task", "failed", now + 1))
  expect(agent(state)).toMatchObject({ status: "completed", result: "new-task completed", endTime: now })
  expect(agent(state)?.error).toBeUndefined()
})

test("Agent recovery follows three runs, preserves same-run steers and ignores old receipt replay", () => {
  const state = recoveryState("both")
  state.messages.root.push(notification("new-task", "completed", resumed + 100))
  state.messages.root.push(receipt("third-task", resumed + 200))
  state.messages.root.push(receipt("third-task", resumed + 400))
  state.messages.root.push(receipt("new-task", resumed + 500))
  state.messages.child.push(reply("third-result", resumed + 300, "completed"))
  expect(agent(state, resumed + 500)).toMatchObject({ status: "completed", result: "third-result completed", endTime: resumed + 300 })
  state.messages.child = [reply("old-reply", old, "failed")]
  expect(agent(state)).toMatchObject({ status: "running", endTime: undefined })
  expect(agent(state)?.result).toBeUndefined()
  state.messages.root.push(notification("third-task", "failed", now))
  expect(agent(state)).toMatchObject({ status: "failed", error: "third-task failed", endTime: now })
})

test.each(["sibling", "foreign"])("Agent recovery scopes SendMessage receipts from a %s Session", sender => {
  const state = recoveryState("notification")
  const sent = state.messages.root.pop()!
  sent.info.sessionID = sender
  state.messages[sender] = [sent]
  state.sessions.push({ ...state.sessions[1], id: sender, parentID: sender === "sibling" ? "root" : undefined })
  const report = notification("new-task", "completed", now)
  if (sender === "sibling") {
    report.info.sessionID = sender
    state.messages[sender].push(report)
  }
  if (sender === "foreign") state.messages.root.push(report)
  expect(agent(state, now, "child")?.status).toBe(sender === "sibling" ? "completed" : "failed")
})

test.each(["shutdown", "refused", "error"])("Agent recovery ignores a %s SendMessage", kind => {
  const state = recoveryState("notification")
  const part = state.messages.root.at(-1)!.parts[0]!
  if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected receipt")
  if (kind === "shutdown") part.state.input.message = { type: "shutdown_request" }
  if (kind === "refused") part.state.metadata.success = false
  if (kind === "error") Object.assign(part.state, { status: "error", error: "Failed admission" })
  expect(agent(state, old, "child")?.status).toBe("failed")
})

test.each(["notification", "output"])("newer %s evidence determines all terminal fields together", source => {
  const state = recoveryState("both")
  state.messages.root.push(notification("new-task", source === "notification" ? "completed" : "failed", now - 20))
  state.messages.root.push(output("new-task", source === "output" ? "completed" : "failed", now - 10))
  if (source === "notification") state.messages.root.push(notification("new-task", "completed", now))
  expect(agent(state)?.status).toBe("completed")
  expect(agent(state)?.error).toBeUndefined()
  expect(agent(state)?.result).toContain("new-task completed")
  expect(agent(state)?.endTime).toBe(source === "notification" ? now : now - 10)
})

test("a resumed foreground Agent remains visible and honors stop, clear and inactive ownership", () => {
  const state = recoveryState("both")
  const launch = state.messages.root[0].parts[0]
  if (launch.type !== "tool" || launch.state.status !== "completed") throw new Error("Expected launch")
  launch.state.metadata = { taskID: "old-task", agentId: "child" }
  launch.state.input.run_in_background = false
  expect(agent(state)).toMatchObject({ status: "running", isBackgrounded: true, endTime: undefined })
  expect(buildTaskViewModel(state, now, new Set(["child"]), undefined, "child").agents[0]?.status).toBe("killed")
  expect(buildTaskViewModel(state, now, undefined, new Set(["child"])).agents).toHaveLength(0)
  state.inactiveSessions = { child: true }
  expect(buildTaskViewModel(state, now).agents).toHaveLength(0)
  expect(agent(state, now, "child")).toMatchObject({ status: "paused", endTime: undefined })
  state.status.child = { type: "busy" }
  expect(agent(state)?.status).toBe("running")
})

test("a registered Agent uses a visible resume receipt before its history loads and remains while viewed", () => {
  const state = recoveryState("notification")
  state.messages.root = [state.messages.root.at(-1)!]
  state.messages.child = []
  expect(agent(state)?.status).toBe("running")
  state.messages.child.push(reply("latest", now, "completed"))
  expect(agent(state)?.status).toBe("completed")
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1).agents).toHaveLength(0)
  expect(agent(state, now + PANEL_GRACE_MS + 1, "child")?.status).toBe("completed")
})

test.each(["notification", "output"])("a registered Agent settles from its current %s before history loads", source => {
  const state = recoveryState("both")
  state.messages.root = [state.messages.root.at(-1)!, notification("old-task", "failed", now + 1)]
  state.messages.child = []
  state.messages.root.push(source === "notification" ? notification("new-task", "completed", now) : output("new-task", "completed", now))
  expect(agent(state)).toMatchObject({ status: "completed", endTime: now })
  expect(agent(state)?.result).toContain("new-task completed")
  expect(agent(state)?.error).toBeUndefined()
})

test.each(outcomes)("Team recovery hides old results during work and uses the current %s outcome", status => {
  const state = recoveryState("both")
  const teams = [{ name: "recovery", leadSessionID: "root", leadAgentId: "lead", createdAt: old,
    members: [{ name: "child", agentId: "child", sessionID: "child", agentType: "explore", cwd: "D:/techCode", joinedAt: old, status: "idle" as const }] }]
  state.status.child = { type: "busy" }
  expect(buildTaskViewModel(state, now, undefined, undefined, undefined, teams).agents[0]?.result).toBeUndefined()
  state.status.child = { type: "idle" }
  state.messages.root.push(notification("new-task", status, now))
  const result = buildTaskViewModel(state, now, undefined, undefined, undefined, teams).agents[0]
  expect(result).toMatchObject({ status, endTime: now })
  expect(result?.error).toBe(status === "failed" ? "new-task failed" : undefined)
  expect(result?.result).toContain(`new-task ${status}`)
})

test("Agent recovery never carries text from an earlier response into an empty new completion", () => {
  const state = recoveryState("both")
  const latest = reply("empty", now, "completed")
  latest.parts = []
  state.messages.child.push(reply("partial", resumed + 1, "completed"), latest)
  expect(agent(state)).toMatchObject({ status: "completed", endTime: now })
  expect(agent(state)?.result).toBeUndefined()
})

test("a completed blocking TaskOutput survives a later-started running poll", () => {
  const state = recoveryState("both")
  const completed = output("new-task", "completed", now - 20)
  const running = output("new-task", "completed", now - 10)
  const completedPart = completed.parts[0]
  const runningPart = running.parts[0]
  if (completedPart.type !== "tool" || completedPart.state.status !== "completed" ||
    runningPart.type !== "tool" || runningPart.state.status !== "completed") throw new Error("Expected polls")
  completedPart.state.time.end = now
  runningPart.state.metadata = { retrieval_status: "not_ready", task: { task_id: "new-task", status: "running" } }
  state.messages.root.push(completed, running)
  expect(agent(state)).toMatchObject({ status: "completed", result: "new-task completed", endTime: now })
})

test("distinct admissions in the same millisecond prefer the later run", () => {
  const state = recoveryState("both")
  state.messages.root.push(receipt("third-task", resumed), notification("third-task", "completed", now))
  expect(agent(state)).toMatchObject({ status: "completed", result: "third-task completed <result> & detail", endTime: now })
})

function agent(state: AppState, time = now, retained?: string) {
  return buildTaskViewModel(state, time, undefined, undefined, retained).agents.find(task => task.id === "child")
}

function recoveryState(source: typeof sources[number]) {
  return {
    sessionID: "root", status: { child: { type: "idle" } }, pendingInputs: {}, permissions: [],
    sessions: ["root", "child"].map(id => ({ id, title: id, agent: "explore", parentID: id === "child" ? "root" : undefined,
      metadata: { forkTranscript: { querySource: "agent:builtin:explore" } }, time: { created: old - 100, updated: old } })),
    messages: {
      root: [tool("Task", "launch", old - 100, { run_in_background: true, subagent_type: "explore" },
        { status: "async_launched", agentId: "child", taskID: "old-task" }),
        ...(source !== "output" ? [notification("old-task", "failed", old)] : []),
        ...(source !== "notification" ? [output("old-task", "failed", old)] : []), receipt("new-task", resumed)],
      child: [reply("old-reply", old, "failed")],
    },
  } as unknown as AppState
}

function tool(name: string, id: string, time: number, input: Record<string, unknown>, metadata: Record<string, unknown>) {
  return { info: { id, sessionID: "root", role: "assistant", time: { created: time },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
    parts: [{ id: `${id}-part`, messageID: id, sessionID: "root", type: "tool", tool: name, callID: id,
      state: { status: "completed", input, metadata, title: name, output: "", time: { start: time, end: time } } }],
  } as MessageBundle
}

function receipt(taskID: string, time: number) {
  return tool("SendMessage", `send-${taskID}-${time}`, time, { to: "child", message: "Continue" },
    { success: true, target: "child", agentId: "child", taskID })
}

function output(taskID: string, status: typeof outcomes[number], time: number) {
  return tool("TaskOutput", `poll-${taskID}-${time}`, time, { task_id: taskID }, {
    retrieval_status: "success", task: { task_id: taskID, status, result: `${taskID} ${status}`,
      ...(status === "failed" ? { error: `${taskID} failed` } : {}) },
  })
}

function notification(taskID: string, status: typeof outcomes[number], time: number) {
  const id = `notification-${taskID}-${time}`
  return { info: { id, sessionID: "root", role: "user", time: { created: time } },
    parts: [{ id: `${id}-text`, sessionID: "root", messageID: id, type: "text", synthetic: true,
      text: `<task-notification><task-id>${taskID}</task-id><status>${status}</status><summary>${taskID} ${status}</summary><result>${taskID} ${status} &lt;result&gt; &amp; detail</result></task-notification>` }],
  } as MessageBundle
}

function reply(id: string, time: number, status: "completed" | "failed") {
  return { info: { id, sessionID: "child", role: "assistant", finish: "stop", time: { created: time, completed: time },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...(status === "failed" ? { error: { name: "UnknownError", data: { message: `${id} failed` } } } : {}) },
    parts: [{ id: `${id}-text`, sessionID: "child", messageID: id, type: "text", text: `${id} ${status}` }],
  } as MessageBundle
}

test.each(["stale", "unloaded", "loaded"])("Team receipt settles resumed task with %s history", history => {
  const state = recoveryState("both")
  const launch = tool("Task", "team-launch", old - 100,
    { run_in_background: true, subagent_type: "explore", name: "worker" },
    { status: "async_launched", teammate: true, agentId: "child", taskID: "child" })
  const sent = tool("SendMessage", "team-send", resumed,
    { to: "worker", message: "Continue" },
    { success: true, target: "worker", message: "Message sent to worker's inbox" })
  const done = notification("team_msg_followup", "completed", now)
  Object.assign(done.parts[0]!, { metadata: {
    taskNotification: true, teamTask: { taskID: "team_msg_followup", childSessionID: "child", inputIDs: ["msg_followup"] },
    origin: { kind: "task-notification", sessionID: "child", taskID: "team_msg_followup" },
  } })
  state.messages.root = [launch, notification("child", "completed", old), sent, done]
  state.messages.child = history === "loaded" ? [reply("current-team-result", now - 1, "completed")]
    : history === "stale" ? [reply("old-team-result", old, "completed")] : []
  const teams = [{ name: "review-team", leadSessionID: "root", leadAgentId: "lead", createdAt: old,
    members: [{ name: "worker", agentId: "child", sessionID: "child", agentType: "explore", cwd: "D:/techCode", joinedAt: old, status: "idle" as const }] }]
  expect(buildTaskViewModel(state, now, undefined, undefined, "child", teams).agents[0]).toMatchObject({
    status: "completed", result: "team_msg_followup completed <result> & detail", endTime: now,
  })
})

test.each(["task", "registered", "roster"])("Team reports identify the current completion through the %s projection", projection => {
  const fixture = teamReportState()
  if (projection !== "task") fixture.state.messages.root.shift()
  if (projection === "roster") fixture.state.sessions[1]!.metadata = undefined
  for (const type of ["busy", "retry", "idle"] as const) {
    fixture.state.status.child = type === "retry" ? { type, attempt: 1, next: now + 1, message: "Retry" } : { type }
    const result = buildTaskViewModel(fixture.state, now, undefined, undefined, undefined, fixture.teams).agents[0]
    expect(result?.status).toBe(type === "idle" ? "completed" : "running")
    expect(result?.result).toBe(type === "idle" ? "current-team completed <result> & detail" : undefined)
    expect(result?.endTime).toBe(type === "idle" ? now : undefined)
  }
})

test("Team notifications retain completion time through late delivery and old initial reports", () => {
  const fixture = teamReportState()
  const older = notification("previous-team", "failed", now + 2_000)
  Object.assign(older.parts[0]!, { metadata: { taskNotification: true,
    teamTask: { childSessionID: "child", taskID: "previous-team", completedAt: now - 1_000 } } })
  fixture.state.messages.root.push(older, notification("child", "failed", now + 3_000))
  const result = buildTaskViewModel(fixture.state, now, undefined, undefined, undefined, fixture.teams).agents[0]
  expect(result).toMatchObject({ status: "completed", result: "current-team completed <result> & detail", endTime: now })
  expect(result?.error).toBeUndefined()
})

test("Team follow-up completion ignores a later poll of the original Task", () => {
  const fixture = teamReportState()
  fixture.state.messages.root.push(output("child", "failed", now + 500))
  expect(buildTaskViewModel(fixture.state, now, undefined, undefined, undefined, fixture.teams).agents[0])
    .toMatchObject({ status: "completed", result: "current-team completed <result> & detail", endTime: now })
})

test.each(["child", "task", "untrusted", "assistant"])("Team completion ignores mismatched %s provenance", mismatch => {
  const fixture = teamReportState()
  const fake = notification("unrelated-task", "failed", now + 100)
  Object.assign(fake.parts[0]!, { metadata: { taskNotification: mismatch !== "untrusted",
    teamTask: { childSessionID: mismatch === "child" ? "another-child" : "child",
      taskID: mismatch === "task" ? "other-task" : "unrelated-task", completedAt: now + 100 } } })
  if (mismatch === "assistant") Object.assign(fake.info, { role: "assistant", finish: "tool-calls" })
  fixture.state.messages.root.push(fake)
  expect(buildTaskViewModel(fixture.state, now, undefined, undefined, undefined, fixture.teams).agents[0])
    .toMatchObject({ status: "completed", result: "current-team completed <result> & detail", endTime: now })
})

test("Team retention ends after all members finish and still honors stop, selection and dismissal", () => {
  const fixture = teamReportState()
  const later = now + PANEL_GRACE_MS + 1
  expect(buildTaskViewModel(fixture.state, later, undefined, undefined, undefined, fixture.teams).agents).toHaveLength(0)
  expect(buildTaskViewModel(fixture.state, later, undefined, undefined, "child", fixture.teams).agents[0])
    .toMatchObject({ result: "current-team completed <result> & detail", endTime: now })
  expect(buildTaskViewModel(fixture.state, now, undefined, new Set(["child"]), undefined, fixture.teams).agents).toHaveLength(0)
  expect(buildTaskViewModel(fixture.state, now, new Set(["child"]), undefined, undefined, fixture.teams).agents[0]?.status).toBe("killed")
})

function teamReportState() {
  const state = recoveryState("both")
  state.sessions[1]!.metadata = { ...state.sessions[1]!.metadata,
    teamTaskBinding: { leadSessionID: "root", teamName: "reports", listID: "reports" } }
  state.messages.child = []
  const current = notification("current-team", "completed", now + 100)
  Object.assign(current.parts[0]!, { metadata: { taskNotification: true,
    teamTask: { childSessionID: "child", taskID: "current-team", completedAt: now } } })
  state.messages.root = [tool("Task", "launch", old, { run_in_background: true },
    { status: "async_launched", teammate: true, agentId: "child", taskID: "child" }), current]
  const teams = [{ name: "reports", leadSessionID: "root", leadAgentId: "lead", createdAt: old,
    members: [{ name: "worker", agentId: "child", sessionID: "child", agentType: "explore", cwd: "D:/techCode", joinedAt: old, status: "idle" as const }] }]
  return { state, teams }
}

test("Team results survive projection expiry while a teammate is running", () => {
  const state = recoveryState("both")
  state.messages.root = [tool("Task", "team-launch", old - 100,
    { run_in_background: true, subagent_type: "explore", name: "worker" },
    { status: "async_launched", teammate: true, agentId: "child", taskID: "child" }),
    notification("child", "completed", now)]
  state.messages.child = []
  state.sessions.push({ ...state.sessions[1]!, id: "peer", parentID: "root" })
  state.status.peer = { type: "busy" }
  const teams = [{ name: "review-team", leadSessionID: "root", leadAgentId: "lead", createdAt: old,
    members: [
      { name: "worker", agentId: "child", sessionID: "child", agentType: "explore", cwd: "D:/techCode", joinedAt: old, status: "idle" as const },
      { name: "peer", agentId: "peer", sessionID: "peer", agentType: "explore", cwd: "D:/techCode", joinedAt: old, status: "active" as const },
    ] }]
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS, undefined, undefined, undefined, teams)
    .agents.find(task => task.id === "child")).toMatchObject({
    status: "completed", result: "child completed <result> & detail", endTime: now,
  })
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1, undefined, undefined, "child", teams)
    .agents.find(task => task.id === "child")).toMatchObject({
    status: "completed", result: "child completed <result> & detail", endTime: now,
  })
  expect(buildTaskViewModel(state, now + PANEL_GRACE_MS + 1, undefined, undefined, undefined, teams)
    .agents.find(task => task.id === "child")).toMatchObject({
    status: "completed", result: "child completed <result> & detail", endTime: now,
  })
})
