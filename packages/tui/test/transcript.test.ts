import { expect, test } from "bun:test"
import { parseProgrammaticOutput } from "../src-ink/transcript"

test("parses background task envelopes without exposing protocol markup", () => {
  expect(parseProgrammaticOutput([
    '<task id="ses_123" state="completed">',
    "<summary>Background task completed: Architect</summary>",
    "<task_result>",
    "## Result",
    "Task graph published.",
    "</task_result>",
    "</task>",
  ].join("\n"))).toEqual({
    kind: "task",
    id: "ses_123",
    state: "completed",
    summary: "Background task completed: Architect",
    body: "## Result\nTask graph published.",
    error: false,
  })
})

test("parses coordinator event envelopes", () => {
  expect(parseProgrammaticOutput([
    '<coordinator-event execution="exe_123" status="completed">',
    "Execution completed.",
    "- 4/4 tasks passed",
    "</coordinator-event>",
  ].join("\n"))).toEqual({
    kind: "coordinator",
    execution: "exe_123",
    status: "completed",
    body: "Execution completed.\n- 4/4 tasks passed",
  })
})

test("parses CCB task notification envelopes without exposing result markup", () => {
  expect(
    parseProgrammaticOutput(
      [
        "<task-notification>",
        "<task-id>exe_123</task-id>",
        "<task-type>local_workflow</task-type>",
        "<status>completed</status>",
        '<summary>Workflow "code-review" completed successfully</summary>',
        "<result>",
        '<coordinator-event execution="exe_123" status="completed">',
        "Execution completed.",
        "</coordinator-event>",
        "</result>",
        "</task-notification>",
      ].join("\n"),
    ),
  ).toEqual({
    kind: "notification",
    id: "exe_123",
    status: "completed",
    summary: 'Workflow "code-review" completed successfully',
  })
})

test("preserves running status for Static Workflow start notifications", () => {
  expect(
    parseProgrammaticOutput(
      [
        "<task-notification>",
        "<task-id>exe_123</task-id>",
        "<task-type>local_workflow</task-type>",
        "<status>running</status>",
        '<summary>Workflow "code-review" started in the background</summary>',
        "</task-notification>",
      ].join("\n"),
    ),
  ).toEqual({
    kind: "notification",
    id: "exe_123",
    status: "running",
    summary: 'Workflow "code-review" started in the background',
  })
})
