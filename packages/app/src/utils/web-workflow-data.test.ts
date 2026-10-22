import { describe, expect, test } from "bun:test"
import type { CoordinatorState, DynamicWorkflowRunProgress, Session } from "@stodex-ai/sdk/v2"
import { sessionWorkflowRuns, workflowItems, workflowPhases, workflowRuns, workflowTokens } from "./web-workflow-data"

const host = "ses_host"
const child: Session = {
  id: "ses_child",
  slug: "child",
  projectID: "project",
  directory: "/project",
  parentID: host,
  title: "Review (@general subagent)",
  version: "1",
  time: { created: 1, updated: 10 },
  metadata: { dynamicWorkflow: { workflowID: "run-owned", hostSessionID: host, agentID: 2 } },
}
const dynamic: DynamicWorkflowRunProgress = {
  runId: "run-owned",
  workflowName: "review-project",
  status: "running",
  hostSessionID: host,
  agents: [{ id: 2, label: "Review", agentType: "general", status: "running", sessionId: child.id, phase: "review" }],
  agentCount: 1,
  phases: [],
  declaredPhases: ["review"],
  currentPhase: "review",
  startedAt: 1,
  updatedAt: 10,
}

describe("Web CCB Workflow data boundary", () => {
  test("one blocked task does not move a phase with running work into completed history", () => {
    const coordinator: CoordinatorState = {
      executions: [],
      execution: { id: "mixed", status: "active", graphRevision: 1, createdAt: 1 },
      tasks: ["blocked", "running", "pending"].map((status, index) => ({
        id: `t-${index}`,
        title: `Candidate ${index}`,
        phase: 1,
        phaseName: "Research",
        status,
        stateKind: status,
        retryCount: 0,
        reviewEscalated: false,
        dependencies: [],
      })),
      jobs: [],
    }
    const item = workflowItems(coordinator, [], new Set(), new Set(), [], {}, {})[0]
    expect(workflowPhases(item)).toEqual([{ id: "1", name: "Research", status: "running", done: 0, total: 3 }])
    expect(item.tasks?.[0].status).toBe("blocked")
  })

  test.each(["active", "cancelled"])(
    "Static phase follows a blocked task instead of three completed attempts (%s)",
    (status) => {
      const coordinator: CoordinatorState = {
        executions: [],
        execution: { id: "static-blocked", status, graphRevision: 1, createdAt: 1 },
        tasks: [
          {
            id: "t-001",
            title: "Inspect evidence",
            phase: 1,
            phaseName: "Audit",
            status: "blocked",
            stateKind: "blocked",
            blockedCode: "production_failed",
            retryCount: 1,
            reviewEscalated: true,
            dependencies: [],
          },
        ],
        jobs: ["worker", "reviewer", "worker"].map((role, index) => ({
          id: `attempt-${index}`,
          taskID: "t-001",
          role,
          status: "completed",
          createdAt: index + 2,
        })),
      }
      const item = workflowItems(coordinator, [], new Set(), new Set(), [], {}, {})[0]
      expect(item.tasks).toEqual(coordinator.tasks)
      expect(item.agents.map((agent) => agent.status)).toEqual(["completed", "completed", "completed"])
      expect(item.agentDone).toBe(3)
      expect(workflowPhases(item)).toEqual([{ id: "1", name: "Audit", status: "failed", done: 0, total: 1 }])
    },
  )

  test("Static phase counts unstarted tasks and does not mistake review dispatch or prior failed attempts for acceptance", () => {
    const coordinator: CoordinatorState = {
      executions: [],
      execution: { id: "static-results", status: "active", graphRevision: 1, createdAt: 1 },
      tasks: [
        { id: "accepted", phase: 1, phaseName: "Repeated", status: "completed", stateKind: "completed" },
        { id: "unstarted", phase: 1, phaseName: "Repeated", status: "pending", stateKind: "waiting" },
        { id: "review", phase: 2, phaseName: "Repeated", status: "pending_review", stateKind: "reviewer_running" },
        { id: "ready", phase: 3, status: "pending_review", stateKind: "review_ready" },
        { id: "done", phase: 4, status: "completed", stateKind: "completed" },
        { id: "cancelled", phase: 5, status: "cancelled", stateKind: "cancelled" },
      ].map((task) => ({ ...task, title: task.id, retryCount: 0, reviewEscalated: false, dependencies: [] })),
      jobs: [{ id: "old-failed", taskID: "done", role: "worker", status: "failed", createdAt: 1 }],
    }
    const item = workflowItems(coordinator, [], new Set(), new Set(), [], {}, {})[0]
    expect(workflowPhases(item)).toEqual([
      { id: "1", name: "Repeated", status: "pending", done: 1, total: 2 },
      { id: "2", name: "Repeated", status: "running", done: 0, total: 1 },
      { id: "3", name: "Phase 3", status: "pending", done: 0, total: 1 },
      { id: "4", name: "Phase 4", status: "completed", done: 1, total: 1 },
      { id: "5", name: "Phase 5", status: "stopped", done: 0, total: 1 },
    ])
    expect(item.agents[0].status).toBe("failed")
  })

  test("Dynamic phases keep declared order, actual phase state and Agent counts", () => {
    const item = workflowItems(
      undefined,
      workflowRuns([
        {
          ...dynamic,
          declaredPhases: ["planned", "review"],
          phases: [
            { title: "planned", status: "done" },
            { title: "recorded", status: "running" },
          ],
        },
      ]),
      new Set(),
      new Set(),
      [child],
      {},
      {},
    )[0]
    expect(item.agents.find((agent) => agent.sessionId === child.id)).toMatchObject({
      createdAt: child.time.created,
      updatedAt: child.time.updated,
    })
    expect(workflowPhases(item)).toEqual([
      { id: "planned", name: "planned", status: "completed", done: 0, total: 0 },
      { id: "review", name: "review", status: "running", done: 0, total: 1 },
      { id: "recorded", name: "recorded", status: "running", done: 0, total: 0 },
    ])
  })

  test.each([
    ["running", "completed", "running"],
    ["running", "running", "running"],
    ["running", "permission", "running"],
    ["running", "paused", "paused"],
    ["running", "failed", "failed"],
    ["running", "stopped", "stopped"],
    ["done", "completed", "completed"],
    ["done", "failed", "failed"],
    ["done", "stopped", "stopped"],
    [undefined, "completed", "completed"],
    [undefined, "running", "running"],
    [undefined, "paused", "paused"],
    [undefined, "failed", "failed"],
    [undefined, "stopped", "stopped"],
  ] as const)("Dynamic phase %s with Agent %s stays %s", (actual, status, expected) => {
    const item = workflowItems(
      undefined,
      workflowRuns([
        {
          ...dynamic,
          phases: actual ? [{ title: "review", status: actual }] : [],
        },
      ]),
      new Set(),
      new Set(),
      [child],
      {},
      {},
    )[0]
    item.agents[0].status = status
    expect(workflowPhases(item)).toEqual([
      {
        id: "review",
        name: "review",
        status: expected,
        done: status === "completed" ? 1 : 0,
        total: 1,
      },
    ])
  })

  test.each([
    ["running", "running"],
    ["done", "completed"],
    [undefined, "pending"],
  ] as const)("empty Dynamic phase %s stays %s", (actual, expected) => {
    const item = workflowItems(
      undefined,
      workflowRuns([
        {
          ...dynamic,
          agents: [],
          agentCount: 0,
          phases: actual ? [{ title: "review", status: actual }] : [],
        },
      ]),
      new Set(),
      new Set(),
      [],
      {},
      {},
    )[0]
    expect(workflowPhases(item)).toEqual([
      {
        id: "review",
        name: "review",
        status: expected,
        done: 0,
        total: 0,
      },
    ])
  })

  test("idle planning metadata does not turn a paused execution into a running or completed run", () => {
    const coordinator: CoordinatorState = {
      executions: [],
      execution: { id: "static-paused", status: "paused", graphRevision: 1, createdAt: 1 },
      tasks: [],
      jobs: [],
    }
    const planning = {
      ...child,
      metadata: { staticWorkflow: { executionID: "static-paused", role: "coordinator", status: "running" } },
    }
    const idle = workflowItems(coordinator, [], new Set(), new Set(), [planning], {}, {})[0]
    expect(idle.status).toBe("paused")
    expect(idle.agents[0].status).toBe("paused")
    expect(idle.agentDone).toBe(0)
    const unknown = workflowItems(
      coordinator,
      [],
      new Set(),
      new Set(),
      [{ ...planning, metadata: { staticWorkflow: { executionID: "static-paused", role: "coordinator" } } }],
      {},
      {},
    )[0]
    expect(unknown.status).toBe("paused")
    expect(unknown.agents[0].status).toBe("paused")
    expect(unknown.agentDone).toBe(0)

    for (const live of [
      { type: "busy" as const },
      { type: "retry" as const, attempt: 1, message: "retry", next: 10 },
    ]) {
      const active = workflowItems(coordinator, [], new Set(), new Set(), [planning], {}, { [child.id]: live })[0]
      expect(active.status).toBe("running")
      expect(active.agents[0].status).toBe("running")
      for (const status of ["completed", "failed", "cancelled"] as const) {
        const terminal = workflowItems(
          coordinator,
          [],
          new Set(),
          new Set(),
          [{ ...planning, metadata: { staticWorkflow: { ...planning.metadata.staticWorkflow, status } } }],
          {},
          { [child.id]: live },
        )[0]
        expect(terminal.status).toBe("paused")
        expect(terminal.agents[0].status).toBe(status === "cancelled" ? "stopped" : status)
      }
    }
    const permission = workflowItems(coordinator, [], new Set(), new Set([child.id]), [planning], {}, {})[0]
    expect(permission.status).toBe("permission")
  })

  test("authoritative running Static job status is not downgraded by an absent scoped session status", () => {
    const coordinator: CoordinatorState = {
      executions: [],
      execution: { id: "static-active", status: "active", graphRevision: 1, createdAt: 1 },
      tasks: [],
      jobs: [{ id: "worker-child", taskID: "task-worker", role: "worker", status: "running", createdAt: 1 }],
    }
    const item = workflowItems(coordinator, [], new Set(), new Set(), [], {}, {})[0]
    expect(item.status).toBe("running")
    expect(item.agents[0].status).toBe("running")
    expect(item.agentDone).toBe(0)
  })

  test("cold completed history leaves context tokens unknown instead of using cumulative progress", () => {
    const result = workflowItems(
      undefined,
      workflowRuns([
        {
          ...dynamic,
          status: "completed",
          agents: [{ ...dynamic.agents[0], status: "done", resultKind: "ok", tokenCount: 40984, toolCount: 2 }],
        },
      ]),
      new Set(),
      new Set(),
      [child],
      {},
      {},
    )[0]
    expect(result.tokens).toBeUndefined()
    expect(result.agents[0].tokenCount).toBeUndefined()
    expect(result.agents[0].toolCount).toBe(2)
    expect(workflowTokens([{ ...result.agents[0], tokenCount: 21601 }], result.agentTotal)).toBe(21601)
  })

  test("a partially measured run never presents a partial sum as complete context usage", () => {
    const agent = workflowItems(undefined, workflowRuns([dynamic]), new Set(), new Set(), [child], {}, {})[0].agents[0]
    expect(
      workflowTokens([
        { ...agent, tokenCount: 100 },
        { ...agent, id: "missing" },
      ]),
    ).toBeUndefined()
    expect(workflowTokens([{ ...agent, tokenCount: 100 }], 2)).toBeUndefined()
    expect(
      workflowTokens([
        { ...agent, tokenCount: 100 },
        { ...agent, id: "measured", tokenCount: 20 },
      ]),
    ).toBe(120)
  })

  test("measured zero and a run with no agents retain a real zero", () => {
    const agent = workflowItems(undefined, workflowRuns([dynamic]), new Set(), new Set(), [child], {}, {})[0].agents[0]
    expect(workflowTokens([{ ...agent, tokenCount: 0 }])).toBe(0)
    expect(workflowTokens([])).toBe(0)
    expect(workflowTokens([], 1)).toBeUndefined()
  })

  test("history belongs to the host session, including pre-hostSessionID snapshots", () => {
    const runs = workflowRuns([
      dynamic,
      { ...dynamic, runId: "run-other", hostSessionID: "ses_other" },
      { ...dynamic, hostSessionID: undefined },
    ])
    expect(sessionWorkflowRuns(runs, host, [child], {}).map((item) => item.runId)).toEqual(["run-owned", "run-owned"])
    expect(sessionWorkflowRuns(runs, "ses_fresh", [child], {})).toEqual([])
    expect(sessionWorkflowRuns(runs, undefined, [child], {})).toEqual([])
    expect(
      sessionWorkflowRuns(
        workflowRuns([{ ...dynamic, hostSessionID: undefined }]),
        host,
        [{ ...child, parentID: "ses_other", metadata: undefined }],
        {},
      ),
    ).toEqual([])
  })

  test("child permission appears in Agent status without replacing its real role or model", () => {
    const items = workflowItems(
      undefined,
      workflowRuns([{ ...dynamic, agents: [{ ...dynamic.agents[0], model: "luna" }] }]),
      new Set([dynamic.runId]),
      new Set([child.id]),
      [child],
      {},
      {},
    )
    expect(items[0].status).toBe("permission")
    expect(items[0].agents[0]).toMatchObject({
      status: "permission",
      role: "general",
      model: "luna",
      sessionId: child.id,
    })
  })

  test("durable terminal agent results win over delayed busy and permission events", () => {
    const items = workflowItems(
      undefined,
      workflowRuns([
        { ...dynamic, status: "failed", agents: [{ ...dynamic.agents[0], status: "done", resultKind: "error" }] },
      ]),
      new Set([dynamic.runId]),
      new Set([child.id]),
      [child],
      {},
      { [child.id]: { type: "busy" } },
    )
    expect(items[0].status).toBe("failed")
    expect(items[0].agents[0].status).toBe("failed")
    expect(items[0].agentDone).toBe(0)
  })

  test("repeated Static phase labels retain distinct IDs and retry attempts", () => {
    const coordinator: CoordinatorState = {
      tasks: [],
      jobs: [],
      executions: [
        {
          execution: { id: "static-run", status: "active", graphRevision: 1, createdAt: 1 },
          tasks: [1, 2].map((id) => ({
            id: `task-${id}`,
            title: `Worker ${id}`,
            phase: id,
            phaseName: "All",
            status: "running",
            stateKind: "running",
            retryCount: 0,
            reviewEscalated: false,
            dependencies: [],
          })),
          jobs: [
            { id: "old", taskID: "task-1", role: "worker", status: "failed", createdAt: 1 },
            { id: "new", taskID: "task-1", role: "worker", status: "running", createdAt: 2 },
            { id: "other", taskID: "task-2", role: "reviewer", status: "completed", createdAt: 3 },
          ],
        },
      ],
    }
    const result = workflowItems(coordinator, [], new Set(), new Set(), [], {}, {})[0]
    expect(result.declaredPhases).toEqual(["1", "2"])
    expect(result.phaseNames).toEqual({ "1": "All", "2": "All" })
    expect(result.agents.map((item) => [item.id, item.phase, item.attempt, item.status])).toEqual([
      ["old", "1", 1, "failed"],
      ["new", "1", 2, "running"],
      ["other", "2", 1, "completed"],
    ])
  })

  test("serialized non-finite counters cannot become actionable Agent IDs", () => {
    const normalized = workflowRuns([
      {
        ...dynamic,
        agentCount: "NaN",
        startedAt: "Infinity",
        agents: [
          { ...dynamic.agents[0], id: "NaN" },
          { ...dynamic.agents[0], id: -1 },
          { ...dynamic.agents[0], tokenCount: "Infinity", toolCount: "NaN" },
        ],
      },
    ])[0]
    expect(normalized.agents).toHaveLength(1)
    expect(normalized.agents[0]).toMatchObject({ id: 2, tokenCount: undefined, toolCount: undefined })
    expect(normalized.agentCount).toBe(0)
    expect(normalized.startedAt).toBe(0)
  })
})
