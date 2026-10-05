import { describe, expect, test } from "bun:test"
import {
  installDynamicWorkflowNotifications,
  type DynamicWorkflowNotifier,
} from "../../src/dynamic-workflow/notifications"
import {
  createDynamicWorkflowProgressBus,
  createDynamicWorkflowProgressStore,
  type DynamicWorkflowRunProgress,
} from "../../src/dynamic-workflow/progress"

describe("Dynamic Workflow notifications", () => {
  test.each([
    ["completed", "completed successfully"],
    ["failed", "failed"],
    ["killed", "was stopped"],
  ] as const)("running -> %s notifies the main agent once", (status, summary) => {
    const { bus, calls } = setup()
    start(bus)
    bus.emit({
      type: "run_done",
      runId: "wfr_live",
      status,
      ...(status === "failed" ? { error: "agent X failed" } : {}),
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.run.status).toBe(status)
    expect(calls[0]?.message).toContain("<task-notification>")
    expect(calls[0]?.message).toContain("<task-id>wfr_live</task-id>")
    expect(calls[0]?.message).toContain("<task-type>local_workflow</task-type>")
    expect(calls[0]?.message).toContain(summary)
    if (status === "failed") expect(calls[0]?.message).toContain("agent X failed")
  })

  test("includes the final result so Main can summarize without polling the workflow", () => {
    const { bus, calls } = setup()
    start(bus)
    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed", returnValue: { findings: 3 } })

    expect(calls[0]?.message).toBe(
      [
        "<task-notification>",
        "<task-id>wfr_live</task-id>",
        "<task-type>local_workflow</task-type>",
        "<status>completed</status>",
        '<summary>Workflow "review-code" completed successfully</summary>',
        '<result>{"findings":3}</result>',
        "</task-notification>",
      ].join("\n"),
    )
  })

  test("does not notify for a historical terminal run hydrated after startup", () => {
    const { store, calls } = setup()
    store.hydrate(run("completed"))
    expect(calls).toHaveLength(0)
  })

  test.each([
    ["bigint", (): unknown => 42n],
    ["cycle", (): unknown => {
      const value: { findings: number; self?: unknown } = { findings: 3 }
      value.self = value
      return value
    }],
  ] as const)("keeps %s results serializable and sends completion once", (_name, result) => {
    const { bus, store, calls } = setup()
    start(bus)
    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed", returnValue: result() })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.message).toContain("<result>")
    expect(() => JSON.stringify(store.list())).not.toThrow()
    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed" })
    expect(calls).toHaveLength(1)
  })

  test("does not notify for running updates or repeated terminal events", () => {
    const { bus, calls } = setup()
    start(bus)
    bus.emit({ type: "phase_started", runId: "wfr_live", phase: "Scan" })
    expect(calls).toHaveLength(0)

    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed" })
    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed" })
    expect(calls).toHaveLength(1)
  })

  test("stops notifying after unsubscribe", () => {
    const bus = createDynamicWorkflowProgressBus()
    const store = createDynamicWorkflowProgressStore(bus)
    const calls: string[] = []
    const unsubscribe = installDynamicWorkflowNotifications(store, (_run, message) => calls.push(message))
    start(bus)
    unsubscribe()
    bus.emit({ type: "run_done", runId: "wfr_live", status: "completed" })
    expect(calls).toHaveLength(0)
  })

  test.each(["completed", "failed", "killed"] as const)("notifies each resumed %s transition without repeating terminal updates", (status) => {
    const fixture = setup()
    for (const attempt of [1, 2, 3]) {
      start(fixture.bus)
      fixture.bus.emit({ type: "run_done", runId: "wfr_live", status })
      fixture.bus.emit({ type: "run_done", runId: "wfr_live", status })
      expect(fixture.calls).toHaveLength(attempt)
    }
  })
})

function setup() {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  const calls: Array<{ run: DynamicWorkflowRunProgress; message: string }> = []
  const notify: DynamicWorkflowNotifier = (run, message) => calls.push({ run, message })
  installDynamicWorkflowNotifications(store, notify)
  return { bus, store, calls }
}

function start(bus: ReturnType<typeof createDynamicWorkflowProgressBus>) {
  bus.emit({ type: "run_started", runId: "wfr_live", workflowName: "review-code", meta: null })
}

function run(status: DynamicWorkflowRunProgress["status"]): DynamicWorkflowRunProgress {
  return {
    runId: "wfr_history",
    workflowName: "historical",
    status,
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
    startedAt: 1,
    updatedAt: 2,
  }
}
