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
