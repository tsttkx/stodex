import { describe, expect, test } from "bun:test"
import type { CoordinatorState, DynamicWorkflowRunProgress, Session } from "@stodex-ai/sdk/v2"
import { sessionWorkflowRuns, workflowItems, workflowRuns, workflowTokens } from "./web-workflow-data"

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
