import { expect, test } from "bun:test"
import { createDynamicWorkflowProgressBus, createDynamicWorkflowProgressStore } from "../../src/dynamic-workflow/progress"

test("failed progress preserves available identity and does not erase earlier usage with missing fields", () => {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  bus.emit({ type: "agent_started", runId: "run", agentId: 0 })
  bus.emit({ type: "agent_progress", runId: "run", agentId: 0, tokenCount: 12, toolCount: 2, sessionId: "ses_failed", model: "test/model" })
  bus.emit({ type: "agent_done", runId: "run", agentId: 0, result: { kind: "dead", reason: "runagent-threw" } })
  expect(store.get("run")?.agents[0]).toMatchObject({ status: "done", resultKind: "dead", tokenCount: 12, toolCount: 2, sessionId: "ses_failed", model: "test/model" })
})

test("stopped journal replay restores child metadata without preceding progress", () => {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  bus.emit({ type: "agent_done", runId: "run", agentId: 0, result: { kind: "dead", reason: "stopped", sessionId: "ses_stopped", model: "test/model", tokenCount: 12, toolCount: 2 } })
  expect(store.get("run")?.agents[0]).toMatchObject({ status: "done", resultKind: "stopped", tokenCount: 12, toolCount: 2, sessionId: "ses_stopped", model: "test/model" })
})

test("whole-run cancellation retains the latest actual child after restart", () => {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  bus.emit({ type: "agent_started", runId: "run", agentId: 0 })
  bus.emit({ type: "agent_progress", runId: "run", agentId: 0, tokenCount: 12, toolCount: 2, sessionId: "ses_first", model: "test/first" })
  bus.emit({ type: "agent_started", runId: "run", agentId: 0 })
  expect(store.get("run")?.agents[0]?.sessionId).toBeUndefined()
  bus.emit({ type: "agent_progress", runId: "run", agentId: 0, tokenCount: 17, toolCount: 3, sessionId: "ses_second", model: "test/second" })
  bus.emit({ type: "run_done", runId: "run", status: "killed" })
  expect(store.get("run")?.agents[0]).toMatchObject({ status: "done", resultKind: "stopped", tokenCount: 17, toolCount: 3, sessionId: "ses_second", model: "test/second" })
})
