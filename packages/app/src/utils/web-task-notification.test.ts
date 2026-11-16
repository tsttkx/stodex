import { expect, test } from "bun:test"
import type { Part, SessionMessage, UserMessage } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages } from "@/context/session-v2-messages"
import { webAgentNotification, webAgentPart, webTaskNotification } from "./web-task-notification"

const envelope =
  '<task-notification>\n<task-id>task_a</task-id>\n<status>completed</status>\n<summary>Agent "Review &amp; verify" completed</summary>\n<usage><duration_ms>107000</duration_ms></usage>\n</task-notification>'
const message = (id: string, text = envelope, metadata?: Record<string, unknown>) => {
  const native: SessionMessage = { type: "user", id, text, metadata, time: { created: 1 } }
  const bundle = adaptSessionMessages([native], undefined)[0]!
  return { info: bundle.info as UserMessage, parts: bundle.parts }
}

test("workflow decision context does not leak its internal envelope into the user timeline", () => {
  const input = message(
    "msg_workflow_notification_current",
    `${envelope}\n<workflow-user-decisions>Historical answers</workflow-user-decisions>`,
  )
  expect(webAgentNotification(input.info.id, webTaskNotification(input.info, input.parts))).toBe(true)
  const pasted = message("human", `${envelope}\n<workflow-user-decisions>Historical answers</workflow-user-decisions>`)
  expect(webTaskNotification(pasted.info, pasted.parts)).toBeUndefined()
})

test.each(["msg_task_notification_task_a", "msg_monitor_task_a_1", "msg_workflow_notification_run_a"])(
  "reserved durable notification %s uses the unchanged CLI summary",
  (id) => {
    const input = message(id)
    const before = structuredClone(input)
    expect(webTaskNotification(input.info, input.parts)).toEqual({
      partID: `${id}:text`,
      text: envelope,
      status: "completed",
      summary: 'Agent "Review & verify" finished · 1m 47s',
    })
    expect(input).toEqual(before)
  },
)

test("explicit task origin recognizes notification IDs without rewriting source data", () => {
  const input = message("msg_external_origin", envelope, {
    taskNotification: true,
    origin: { kind: "task-notification" },
  })
  expect(webTaskNotification(input.info, input.parts)?.summary).toBe('Agent "Review & verify" finished · 1m 47s')
})

test("human pasted XML, malformed reserved envelopes, and mixed parts keep their entire ordinary message", () => {
  for (const input of [
    message("msg_human_paste"),
    message("msg_human_origin", envelope, { taskNotification: true, origin: { kind: "user" } }),
    message("msg_task_notification_invalid", `Please explain this XML:\n${envelope}`),
    message("msg_task_notification_partial", "<task-notification><task-id>x</task-id>"),
    message("msg_task_notification_no_summary", "<task-notification><task-id>x</task-id></task-notification>"),
  ])
    expect(webTaskNotification(input.info, input.parts)).toBeUndefined()
  const mixed = message("msg_task_notification_mixed")
  expect(webTaskNotification(mixed.info, [...mixed.parts, { ...mixed.parts[0]!, id: "second-part" }])).toBeUndefined()
})

test("workflow failure uses CLI nested-result cleanup while monitor notifications need no status", () => {
  const failed = message(
    "msg_workflow_notification_failure",
    '<task-notification><task-id>run_a</task-id><status>failed</status><task-type>local_workflow</task-type><summary>Workflow failed</summary><result>&lt;coordinator-event execution="run_a" status="failed"&gt;<!--planning-session:internal-->Actual failure&lt;/coordinator-event&gt;</result></task-notification>',
  )
  expect(webTaskNotification(failed.info, failed.parts)?.summary).toBe("Workflow failed\nActual failure")
  const monitor = message(
    "msg_monitor_task_a_1",
    '<task-notification><task-id>task_a</task-id><summary>Monitor event: "Build"</summary><event>ready</event></task-notification>',
  )
  expect(webTaskNotification(monitor.info, monitor.parts)).toMatchObject({
    status: "",
    summary: 'Monitor event: "Build"',
  })
})

test("only trusted ordinary agent, Team and Workflow notifications move out of the main transcript", () => {
  const plain = message("msg_task_notification_task_a")
  expect(webAgentNotification(plain.info.id, webTaskNotification(plain.info, plain.parts))).toBe(true)
  const team = message(
    "msg_team_result_ses_team_a",
    '<task-notification><task-id>ses_team_a</task-id><status>completed</status><summary>Teammate "Review" completed</summary></task-notification>',
    { taskNotification: true, origin: { kind: "task-notification" } },
  )
  expect(webAgentNotification(team.info.id, webTaskNotification(team.info, team.parts))).toBe(true)
  const monitor = message(
    "msg_monitor_task_a_1",
    '<task-notification><task-id>task_a</task-id><summary>Monitor event: "Build"</summary><event>ready</event></task-notification>',
  )
  expect(webAgentNotification(monitor.info.id, webTaskNotification(monitor.info, monitor.parts))).toBe(false)
  const workflow = message(
    "msg_workflow_notification_run_a",
    "<task-notification><task-id>run_a</task-id><task-type>local_workflow</task-type><summary>Workflow completed</summary></task-notification>",
  )
  expect(webAgentNotification(workflow.info.id, webTaskNotification(workflow.info, workflow.parts))).toBe(true)
  const pasted = message("msg_user_xml")
  expect(webAgentNotification(pasted.info.id, webTaskNotification(pasted.info, pasted.parts))).toBe(false)
})

test("Team message origin moves teammate replies to the card without hiding user XML", () => {
  const text = '<teammate-message from="ledger-core" summary="Core complete">The contract is ready.</teammate-message>'
  const metadata = {
    origin: { kind: "team-message", sessionID: "ses_team_core" },
    teamMessage: { from: "ledger-core", senderSessionID: "ses_team_core" },
  }
  const input = message("msg_team_delivery", text, metadata)
  const before = structuredClone(input)
  expect(webAgentNotification(input.info.id, webTaskNotification(input.info, input.parts))).toBe(true)
  expect(input).toEqual(before)
  for (const other of [
    message("msg_paste", text),
    message("msg_team_paste", text),
    message("msg_team_partial", '<teammate-message from="ledger-core">', metadata),
    message("msg_team_mixed", `Explain this:\n${text}`, metadata),
    message("msg_team_wrong", text, { ...metadata, origin: { kind: "user" } }),
    message("msg_team_mismatch", text, { ...metadata, origin: { kind: "team-message", sessionID: "ses_other" } }),
  ])
    expect(webTaskNotification(other.info, other.parts)).toBeUndefined()
})

test("ordinary progress authenticates the envelope against its persisted sender and task", () => {
  const from = { agentId: "ses_source", taskID: "task_source", name: "Audit" }
  const body = "Review the literal <result>sample</result>."
  const text = `<agent-message>\n${JSON.stringify({ from, message: body, summary: "Progress" })}\n</agent-message>`
  const origin = { kind: "agent-message", taskID: from.taskID, sessionID: from.agentId }
  const trusted = message("msg_agent_progress_1", text, { ordinaryTaskProgress: true, origin })
  const notice = webTaskNotification(trusted.info, trusted.parts)
  expect(webAgentNotification(trusted.info.id, notice)).toBe(true)
  expect(notice?.agentMessage).toEqual({ id: from.taskID, childID: from.agentId, name: from.name, message: body, summary: "Progress" })
  for (const other of [
    message("msg_agent_progress_paste", text),
    message("bad-task", text, { ordinaryTaskProgress: true, origin: { ...origin, taskID: "other" } }),
    message("bad-sender", text, { ordinaryTaskProgress: true, origin: { ...origin, sessionID: "other" } }),
    message("malformed", "<agent-message>{</agent-message>", { ordinaryTaskProgress: true, origin }),
  ]) expect(webTaskNotification(other.info, other.parts)).toBeUndefined()
})

test("agent management moves to the card in every tool state while shell output stays in the timeline", () => {
  const tool = (name: string, input = {}, status = "completed"): Part => ({
    id: name,
    sessionID: "session",
    messageID: "message",
    type: "tool",
    tool: name,
    callID: name,
    state:
      status === "pending"
        ? { status, input, raw: "" }
        : status === "running"
          ? { status, input, time: { start: 1 } }
          : status === "error"
            ? { status, input, error: "Launch failed", time: { start: 1, end: 2 } }
            : { status: "completed", input, metadata: {}, output: "done", title: name, time: { start: 1, end: 2 } },
  })
  for (const name of [
    "task",
    "workflow",
    "TeamCreate",
    "TeamDelete",
    "SendMessage",
    "TaskCreate",
    "TaskUpdate",
    "TaskList",
    "TaskGet",
    "list_agents",
  ])
    for (const state of ["pending", "running", "completed", "error"])
      expect(webAgentPart(tool(name, {}, state))).toBe(true)
  expect(webAgentPart(tool("TaskOutput", { task_id: "task_child" }))).toBe(true)
  expect(webAgentPart(tool("TaskStop", { task_id: "ses_team_child" }))).toBe(true)
  for (const name of ["TaskOutput", "TaskStop"]) expect(webAgentPart(tool(name, { task_id: "shell_123" }))).toBe(false)
  for (const name of ["bash", "read", "edit", "mcp_team_search"]) expect(webAgentPart(tool(name))).toBe(false)
  const text: Part = {
    id: "part",
    sessionID: "session",
    messageID: "message",
    type: "text",
    text: "Explain the Workflow permission",
  }
  expect(webAgentPart(text)).toBe(false)
  const permission = {
    ...text,
    synthetic: true,
    metadata: { modelVisible: false, workflowInteraction: { kind: "permission" } },
  }
  expect(webAgentPart(permission)).toBe(true)
  expect(webAgentPart({ ...permission, synthetic: false })).toBe(false)
})
