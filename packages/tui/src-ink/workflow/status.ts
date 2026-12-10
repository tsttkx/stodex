import type { Theme } from "@anthropic/ink"
import type { AppState, DynamicWorkflowAgent, DynamicWorkflowRun } from "../state"
import { formatNumber } from "../../src-claude/utils/format"

export type WorkflowStatus = "running" | "completed" | "paused" | "failed" | "stopped" | "permission"

export const WORKFLOW_STATUS_GLYPH: Record<WorkflowStatus, string> = {
  running: "◌",
  completed: "✓",
  paused: "Ⅱ",
  permission: "!",
  failed: "×",
  stopped: "■",
}

export const WORKFLOW_STATUS_COLOR: Record<WorkflowStatus, keyof Theme> = {
  running: "claude",
  completed: "success",
  paused: "warning",
  permission: "warning",
  failed: "error",
  stopped: "subtle",
}

export function isStaticWorkflowUnfinished(status: string) {
  return ["active", "pausing", "paused", "cancelling"].includes(status)
}

export function staticWorkflowStatus(
  status: string,
  graphRevision: number | string,
  hasRunningPlanningAgent: boolean,
  waitingPermission = false,
  planningStatus?: string,
): WorkflowStatus {
  // A failed planning result is durable even though the execution's confirmation gate stays paused.
  if (status === "paused" && Number(graphRevision) === 0 && planningStatus === "failed") return "failed"
  if (waitingPermission && ["active", "pausing", "paused"].includes(status)) return "permission"
  // Publishing a graph does not finish planning or its confirmation gate.
  if (status === "paused") return hasRunningPlanningAgent ? "running" : "paused"
  if (["active", "pausing", "cancelling"].includes(status)) return "running"
  if (["completed", "succeeded"].includes(status)) return "completed"
  if (["failed", "blocked"].includes(status)) return "failed"
  return "stopped"
}

export function staticWorkflowPlanningStatus(executionID: string, sessions: AppState["sessions"]) {
  const latest = sessions
    .filter((session) => {
      const metadata = session.metadata?.staticWorkflow
      return metadata && typeof metadata === "object" && "executionID" in metadata &&
        metadata.executionID === executionID && "role" in metadata && metadata.role === "coordinator"
    })
    .reduce<AppState["sessions"][number] | undefined>((latest, session) =>
      !latest || session.time.created > latest.time.created ? session : latest, undefined)
  const metadata = latest?.metadata?.staticWorkflow
  return metadata && typeof metadata === "object" && "status" in metadata && typeof metadata.status === "string"
    ? metadata.status
    : undefined
}

export function staticWorkflowAgentStatus(status: string | undefined, sessionRunning = false): WorkflowStatus {
  // A durable terminal result wins over delayed session busy/retry events.
  if (!status) return sessionRunning ? "running" : "completed"
  if (["completed", "done"].includes(status)) return "completed"
  if (["failed", "blocked", "error", "orphaned"].includes(status)) return "failed"
  if (["cancelled", "superseded"].includes(status)) return "stopped"
  if (["paused", "pending", "pending_review", "waiting"].includes(status)) return "paused"
  return "running"
}

/** A finished provider session is not proof that its deliverable passed the gates. */
export function staticWorkflowAcceptance(job: { status: string; role: string; acceptance?: string; reviewVerdict?: string; acceptanceReason?: string }) {
  if (job.status !== "completed") return {}
  const verdict = job.reviewVerdict?.toUpperCase()
  return {
    resultKind: job.acceptance === "accepted" ? "ok" : job.acceptance === "rejected" ? "dead" : "unknown",
    outcomeLabel: job.acceptance === "accepted"
      ? job.role === "reviewer" ? "审查已验收" : "产物已接收"
      : job.acceptance === "rejected" ? `${verdict ? `${verdict} · ` : ""}未验收`
      : job.acceptance === "unsubmitted" ? "结论未提交"
      : `${verdict ? `${verdict} · ` : ""}验收未确认`,
    acceptanceReason: job.acceptanceReason,
  }
}

export const STATUS_DOT: Record<DynamicWorkflowRun["status"], string> = {
  running: "●",
  completed: "✓",
  failed: "✗",
  killed: "■",
}

export const RUN_STATUS_COLOR: Record<DynamicWorkflowRun["status"], keyof Theme> = {
  running: "warning",
  completed: "success",
  failed: "error",
  killed: "subtle",
}

export const RUN_STATUS_TEXT: Record<DynamicWorkflowRun["status"], string> = {
  running: "running",
  completed: "done",
  failed: "failed",
  killed: "killed",
}

export type PhaseStatus = "running" | "done" | "pending" | "killed"

export const PHASE_MARK: Record<PhaseStatus, string> = {
  killed: "■",
  running: "●",
  done: "✓",
  pending: "○",
}

export const PHASE_COLOR: Record<PhaseStatus, keyof Theme> = {
  killed: "subtle",
  running: "warning",
  done: "success",
  pending: "subtle",
}

export function agentVisual(agent: DynamicWorkflowAgent): { mark: string; color: keyof Theme } {
  if (agent.status === "running") return { mark: "●", color: "warning" }
  if (agent.resultKind === "dead") return { mark: "✗", color: "error" }
  return { mark: "✓", color: "success" }
}

export function formatTokenCount(value: number | undefined) {
  return formatNumber(value ?? 0)
}

export function agentMetaText(agent: DynamicWorkflowAgent) {
  return [
    agent.model,
    `${formatTokenCount(agent.tokenCount)} tok`,
    `${agent.toolCount ?? 0} tool`,
  ].filter((part): part is string => Boolean(part)).join(" · ")
}

export function workflowAgentVisual(status: WorkflowStatus) {
  return {
    mark: WORKFLOW_STATUS_GLYPH[status],
    color: WORKFLOW_STATUS_COLOR[status],
  }
}
