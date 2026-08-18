import { describe, expect, test } from "bun:test"
import {
  clampSelected,
  isRunTerminatedTransition,
  workflowDetailHeight,
  workflowPanelWidth,
  workflowWheelTarget,
} from "../src-ink/workflow/WorkflowsPanel"
import { truncateLabel } from "../src-ink/workflow/AgentList"
import { stringWidth } from "@anthropic/ink"
import { filterActiveRuns, filterAgentsByPhase, formatDuration, mergePhases } from "../src-ink/workflow/selectors"
import { staticWorkflowStatus } from "../src-ink/workflow/status"
import { routeWorkflowKey } from "../src-ink/workflow/useWorkflowKeyboard"
import type { DynamicWorkflowRun } from "../src-ink/state"

const run: DynamicWorkflowRun = {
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
      { title: "Scan", status: "done", done: 1, total: 1 },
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

  test("truncates mixed-width Agent labels by terminal cells", () => {
    expect(stringWidth(truncateLabel("搜索:TypeScript错误处理", 12))).toBeLessThanOrEqual(12)
    expect(truncateLabel("verify:very-long-dimension#12", 18)).toEndWith("…#12")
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
    expect(staticWorkflowStatus("paused", 1, true)).toBe("paused")
    expect(staticWorkflowStatus("active", 1, true)).toBe("running")
  })

  test("routes wheel input only to the Result or Activity region under the pointer", () => {
    const result = { containsPoint: (col: number, row: number) => col >= 40 && row >= 8 && row < 14 }
    const activity = { containsPoint: (col: number, row: number) => col >= 40 && row >= 16 && row < 22 }

    expect(workflowWheelTarget([result, activity], 60, 10)).toBe(0)
    expect(workflowWheelTarget([result, activity], 60, 18)).toBe(1)
    expect(workflowWheelTarget([result, activity], 10, 10)).toBe(-1)
    expect(workflowWheelTarget([result, activity], 60, 15)).toBe(-1)
  })

  test("caps the Workflow detail viewport while shrinking for smaller terminals", () => {
    expect(workflowPanelWidth(180)).toBe(120)
    expect(workflowPanelWidth(100)).toBe(96)
    expect(workflowDetailHeight(60)).toBe(20)
    expect(workflowDetailHeight(18)).toBe(6)
  })
})
