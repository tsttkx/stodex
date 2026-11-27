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

test("each canvas node counts distinct model calls once across retries, replay, and iteration addresses", () => {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  const runId = "canvas"
  const first = "root/loop/0/n_model"
  const second = "root/loop/1/n_model"
  const start = () => {
    bus.emit({ type: "run_started", runId, workflowName: "studio-lesson", meta: null })
    for (const address of [first, second]) bus.emit({ type: "log", runId,
      message: "studio-node " + JSON.stringify({ node: "n_model", title: "Review", kind: "llm",
        scope: "loop", address, status: "running" }) })
  }
  const finish = (agentId: number, traceAddress: string, tokenCount?: number) =>
    bus.emit({ type: "agent_done", runId, agentId, traceAddress, result: {
      kind: "dead", reason: "runagent-threw", ...(tokenCount !== undefined ? { tokenCount } : {}),
    } })
  const counts = () => store.get(runId)?.nodeTrace?.map(step => step.tokenCount)
  start()
  finish(0, first, 8)
  finish(0, first, 8)
  finish(1, first, 12)
  finish(1, first, 13)
  finish(2, second)
  expect(counts()).toEqual([21, undefined])
  finish(2, second, 0)
  expect(counts()).toEqual([21, 0])
  start()
  finish(0, first, 8)
  finish(1, first, 13)
  finish(2, second, 0)
  expect(counts()).toEqual([21, 0])

  const resumed = createDynamicWorkflowProgressStore(createDynamicWorkflowProgressBus())
  resumed.hydrate(structuredClone(store.get(runId)!))
  resumed.apply({ type: "agent_done", runId, agentId: 1, traceAddress: first,
    result: { kind: "dead", reason: "runagent-threw", tokenCount: 13 } })
  expect(resumed.get(runId)?.nodeTrace?.[0]?.tokenCount).toBe(21)
})
