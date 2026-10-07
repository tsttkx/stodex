import { expect, test } from "bun:test"
import type { SessionMessage, UserMessage } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages } from "@/context/session-v2-messages"
import { webTaskNotification } from "./web-task-notification"

const envelope =
  '<task-notification>\n<task-id>task_a</task-id>\n<status>completed</status>\n<summary>Agent "Review &amp; verify" completed</summary>\n<usage><duration_ms>107000</duration_ms></usage>\n</task-notification>'
const message = (id: string, text = envelope, metadata?: Record<string, unknown>) => {
  const native: SessionMessage = { type: "user", id, text, metadata, time: { created: 1 } }
  const bundle = adaptSessionMessages([native], undefined)[0]!
  return { info: bundle.info as UserMessage, parts: bundle.parts }
}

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
