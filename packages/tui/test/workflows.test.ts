import { describe, expect, test } from "bun:test"
import { clampSelected, isRunTerminatedTransition } from "../src-ccb/workflow/panel/WorkflowsPanel"
import { truncateLabel } from "../src-ccb/workflow/panel/AgentList"
import { filterActiveRuns, filterAgentsByPhase, formatDuration, mergePhases } from "../src-ccb/workflow/panel/selectors"
import type { RunProgress } from "../src-ccb/workflow/progress/store"
import { staticWorkflowStatus } from "../src-ink/workflow/status"
import { routeWorkflowKey } from "../src-ccb/workflow/panel/useWorkflowKeyboard"

const run: RunProgress = {
  runId: "wfr_test",
  workflowName: "review",
  status: "running",
  phases: [{ title: "Scan", status: "running" }],
  declaredPhases: ["Scan", "Verify"],
  currentPhase: "Scan",
  agents: [
    { id: 1, label: "scan", phase: "Scan", status: "done", resultKind: "ok" },
    { id: 2, label: "verify", phase: "Verify", status: "running" },
    { id: 3, label: "report", phase: "Report", status: "done", resultKind: "ok" },
  ],
  agentCount: 3,
  startedAt: 0,
  updatedAt: 1000,
}

describe("CCB workflow panel logic", () => {
  test("merges declared, actual, and agent-only phases in display order", () => {
    expect(mergePhases(run)).toEqual([
      { title: "Scan", status: "running", done: 1, total: 1 },
      { title: "Verify", status: "running", done: 0, total: 1 },
      { title: "Report", status: "done", done: 1, total: 1 },
    ])
    expect(filterAgentsByPhase(run.agents, "Verify").map((agent) => agent.id)).toEqual([2])
  })

  test("routes the original panel navigation and confirmation keys", () => {
    expect(routeWorkflowKey("\t", { tab: true })).toBe("nextTab")
    expect(routeWorkflowKey("\t", { tab: true, shift: true })).toBe("prevTab")
    expect(routeWorkflowKey("", { leftArrow: true })).toBe("focusLeft")
    expect(routeWorkflowKey("x", {})).toBe("killAgent")
    expect(routeWorkflowKey("K", {})).toBe("killWorkflow")
    expect(routeWorkflowKey("r", {})).toBe("resume")
    expect(routeWorkflowKey("y", {}, "confirm")).toBe("confirmYes")
    expect(routeWorkflowKey("", { escape: true }, "confirm")).toBe("confirmNo")
  })

  test("clamps selection and recognizes a same-run terminal transition", () => {
    expect(clampSelected(9, 3)).toBe(2)
    expect(clampSelected(-1, 3)).toBe(0)
    expect(formatDuration(65_000)).toBe("1m05s")
    expect(
      isRunTerminatedTransition({ runId: "wfr_test", status: "running" }, { runId: "wfr_test", status: "completed" }),
    ).toBe(true)
    expect(
      isRunTerminatedTransition({ runId: "wfr_other", status: "running" }, { runId: "wfr_test", status: "completed" }),
    ).toBe(false)
  })

  test("preserves the CCB Agent label truncation contract", () => {
    expect(truncateLabel("verify:correctness#0", 18)).toBe("verify:correctn…#0")
    expect(truncateLabel("a-very-long-label-no-suffix", 18)).toBe("a-very-long-label-")
  })

  test("keeps terminal Workflow history out of the active panel", () => {
    expect(
      filterActiveRuns([
        run,
        { ...run, runId: "wfr_completed", status: "completed" },
        { ...run, runId: "wfr_failed", status: "failed" },
        { ...run, runId: "wfr_killed", status: "killed" },
      ]).map((item) => item.runId),
    ).toEqual(["wfr_test"])
  })

  test("shows active Static Workflow planning without weakening real pause state", () => {
    expect(staticWorkflowStatus("paused", 0, true)).toBe("running")
    expect(staticWorkflowStatus("paused", 0, false)).toBe("paused")
    expect(staticWorkflowStatus("paused", 1, true)).toBe("running")
    expect(staticWorkflowStatus("paused", 1, false)).toBe("paused")
    expect(staticWorkflowStatus("active", 1, true)).toBe("running")
    expect(staticWorkflowStatus("active", 1, false, true)).toBe("permission")
    expect(staticWorkflowStatus("blocked", 1, false, true)).toBe("failed")
    expect(staticWorkflowStatus("paused", 0, true, true, "failed")).toBe("failed")
    expect(staticWorkflowStatus("paused", 0, true, false, "running")).toBe("running")
    expect(staticWorkflowStatus("paused", 1, false, false, "failed")).toBe("paused")
    expect(staticWorkflowStatus("completed", 0, false, false, "failed")).toBe("completed")
  })

})
