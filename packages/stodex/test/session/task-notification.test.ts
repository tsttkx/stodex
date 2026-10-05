import { describe, expect, test } from "bun:test"
import { renderTaskNotification } from "../../src/session/task-notification"

describe("CCB task notification protocol", () => {
  test("renders the complete local Agent notification shape", () => {
    expect(
      renderTaskNotification({
        taskID: "agent-001",
        toolUseID: "call-001",
        outputFile: "D:/tmp/agent-001.output",
        status: "completed",
        summary: 'Agent "refactor auth" completed',
        result: "Done!",
        usage: { totalTokens: 5000, toolUses: 3, durationMs: 10000 },
        worktree: { path: "D:/tmp/worktree", branch: "agent-001" },
      }),
    ).toBe(
      [
        "<task-notification>",
        "<task-id>agent-001</task-id>",
        "<tool-use-id>call-001</tool-use-id>",
        "<output-file>D:/tmp/agent-001.output</output-file>",
        "<status>completed</status>",
        '<summary>Agent "refactor auth" completed</summary>',
        "<result>Done!</result>",
        "<usage><total_tokens>5000</total_tokens><tool_uses>3</tool_uses><duration_ms>10000</duration_ms></usage>",
        "<worktree><worktreePath>D:/tmp/worktree</worktreePath><worktreeBranch>agent-001</worktreeBranch></worktree>",
        "</task-notification>",
      ].join("\n"),
    )
  })

  test("renders the exact CCB Workflow terminal envelope", () => {
    expect(
      renderTaskNotification({
        taskID: "wfr-001",
        taskType: "local_workflow",
        status: "failed",
        summary: 'Workflow "review-code" failed: agent X failed',
      }),
    ).toBe(
      [
        "<task-notification>",
        "<task-id>wfr-001</task-id>",
        "<task-type>local_workflow</task-type>",
        "<status>failed</status>",
        '<summary>Workflow "review-code" failed: agent X failed</summary>',
        "</task-notification>",
      ].join("\n"),
    )
  })
})
