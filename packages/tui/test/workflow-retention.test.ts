import { expect, test } from "bun:test"
import { retainWorkflowRows, WORKFLOW_FOOTER_GRACE_MS } from "../src-ink/workflow/retention"
import type { LocalWorkflowTask } from "../src-ink/tasks/types"
import { sessionWorkflowRuns } from "../src-ink/workflow/session"
import type { AppState, DynamicWorkflowRun } from "../src-ink/state"

const task: LocalWorkflowTask = {
  type: "local_workflow", id: "run", workflowName: "Research", workflowKind: "dynamic",
  description: "Research", status: "running", startTime: 1, agentCount: 1,
}

test.each(["completed", "failed", "killed"] as const)("%s footer expires after observation, not the server timestamp", (status) => {
  const active = retainWorkflowRows([task], [], new Map(), 1_000, [])
  const history = [{ ...task, status, endTime: 2 }]
  const completed = retainWorkflowRows([], history, active.deadlines, 10_000, [])
  expect(completed.rows).toEqual(history)
  expect(retainWorkflowRows([], history, completed.deadlines, 10_000 + WORKFLOW_FOOTER_GRACE_MS - 1, []).rows).toEqual(history)
  const expired = retainWorkflowRows([], history, completed.deadlines, 10_000 + WORKFLOW_FOOTER_GRACE_MS, [])
  expect(expired.rows).toEqual([])
  expect(retainWorkflowRows([], history, expired.deadlines, 100_000, []).rows).toEqual([])
  expect(history).toHaveLength(1)
})

test("selection and viewing pin only that workflow; unpinning releases an expired row", () => {
  const other = { ...task, id: "other" }
  const active = retainWorkflowRows([task, other], [], new Map(), 1_000, [])
  const history = [task, other].map((item) => ({ ...item, status: "completed" as const }))
  const completed = retainWorkflowRows([], history, active.deadlines, 2_000, [])
  for (const pinned of [[task.id, undefined], [undefined, task.id]]) {
    const kept = retainWorkflowRows([], history, completed.deadlines, 100_000, pinned)
    expect(kept.rows.map((item) => item.id)).toEqual([task.id])
    expect(retainWorkflowRows([], history, kept.deadlines, 100_001, []).rows).toEqual([])
  }
})

test("restored history does not reappear in the footer and an active resumed run is retained", () => {
  const history = [{ ...task, status: "completed" as const }]
  expect(retainWorkflowRows([], history, new Map(), 100_000, [task.id]).rows).toEqual([])
  expect(retainWorkflowRows([task], [], new Map([[task.id, 1]]), 100_000, []).rows).toEqual([task])
})

test("Workflow history follows the host session and does not leak into a fresh session", () => {
  const run: DynamicWorkflowRun = { runId: "run", workflowName: "Research", hostSessionID: "host", status: "completed",
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0, startedAt: 1, updatedAt: 2 }
  expect(sessionWorkflowRuns([run], "host", [], {})).toEqual([run])
  expect(sessionWorkflowRuns([run], "new", [], {})).toEqual([])
  expect(sessionWorkflowRuns([run], undefined, [], {})).toEqual([])
  const legacy = { ...run, hostSessionID: undefined }
  const sessions: AppState["sessions"] = [{ id: "child", parentID: "host", title: "Research", slug: "child",
    directory: "D:\\project", projectID: "project", version: "1", time: { created: 1, updated: 2 },
    metadata: { dynamicWorkflow: { workflowID: "run", hostSessionID: "host" } } }]
  expect(sessionWorkflowRuns([legacy], "host", sessions, {})).toEqual([legacy])
  expect(sessionWorkflowRuns([legacy], "new", sessions, {})).toEqual([])
  expect(sessionWorkflowRuns([legacy], "host", [], {})).toEqual([])
})
