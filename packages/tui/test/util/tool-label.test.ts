import { describe, expect, test } from "bun:test"
import { summarizeShellCommand, toolLabel } from "../../src/util/tool-label"

describe("tool labels", () => {
  test("keeps coordinator actions distinct without exposing noisy parameters", () => {
    expect(toolLabel("coordinator_execution", { mode: "new", label: "AI English course" })).toBe(
      "Pipeline · create · AI English course",
    )
    expect(toolLabel("coordinator_graph", {}, { revision: 2 })).toBe("Blueprint · inspect · rev 2")
    expect(
      toolLabel(
        "coordinator_graph",
        { source: "D:\\ts3\\.stodex\\executions\\exe_123\\plan\\task-graph.json", expected_revision: 2 },
        { revision: 3 },
      ),
    ).toBe("Blueprint · publish · plan/task-graph.json → rev 3")
    expect(toolLabel("coordinator_control", { action: "resume", reason: "long user-facing reason" })).toBe(
      "Pipeline · resume",
    )
    expect(toolLabel("coordinator_control", { action: "retry_task", task_id: "t-002" })).toBe("Task · retry · t-002")
    expect(toolLabel("coordinator_tick", { import_from: "C:\\Temp\\task-graph.json" })).toBe(
      "Blueprint · import · task-graph.json",
    )
    expect(toolLabel("coordinator_status", {})).toBe("Pipeline · status")
    expect(toolLabel("coordinator_listen", {})).toBe("Pipeline · wait for workers")
    expect(toolLabel("coordinator_operations", { action: "retry", outbox_id: "out-1" })).toBe(
      "Operations · retry · out-1",
    )
    expect(toolLabel("coordinator_context_fetch", { requests: [{ path: "a.ts" }, { path: "b.ts" }] })).toBe(
      "Context · load · 2 files",
    )
    expect(toolLabel("coordinator_review_verdict", { verdict: "pass" }, { taskID: "t-003" })).toBe(
      "Review · pass · t-003",
    )
  })

  test("summarizes long and multiline shell commands without changing the stored command", () => {
    expect(summarizeShellCommand("Get-Content task-graph.json -Raw\nSelect-Object -First 5")).toBe(
      "Get-Content task-graph.json -Raw …",
    )
    expect(summarizeShellCommand("123456789", 6)).toBe("12345…")
  })
})
