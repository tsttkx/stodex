import type { DynamicWorkflowAgent, DynamicWorkflowRun } from "../state"
import type { PhaseStatus } from "./status"

export const ALL_PHASE = "All"

export type MergedPhase = {
  title: string
  status: PhaseStatus
  done: number
  total: number
}

function derivePhaseStatus(
  actual: { status: "running" | "done" } | undefined,
  agents: DynamicWorkflowAgent[],
): PhaseStatus {
  if (actual?.status === "done") return "done"
  if (actual?.status === "running") return "running"
  if (agents.length > 0) return agents.every((agent) => agent.status === "done") ? "done" : "running"
  return "pending"
}

export function mergePhases(run: Pick<DynamicWorkflowRun, "declaredPhases" | "phases" | "agents">): MergedPhase[] {
  const actualByTitle = new Map(run.phases.map((phase) => [phase.title, phase]))
  const titles = [
    ...run.declaredPhases,
    ...run.phases.map((phase) => phase.title),
    ...run.agents.flatMap((agent) => (agent.phase ? [agent.phase] : [])),
  ].filter((title, index, all) => all.indexOf(title) === index)
  return titles.map((title) => {
    const agents = run.agents.filter((agent) => agent.phase === title)
    return {
      title,
      status: derivePhaseStatus(actualByTitle.get(title), agents),
      done: agents.filter((agent) => agent.status === "done").length,
      total: agents.length,
    }
  })
}

export function filterAgentsByPhase(agents: DynamicWorkflowAgent[], selectedPhase?: string) {
  if (selectedPhase === undefined || selectedPhase === ALL_PHASE) return agents
  return agents.filter((agent) => agent.phase === selectedPhase)
}

export function filterActiveRuns(runs: DynamicWorkflowRun[]) {
  return runs.filter((run) => run.status === "running")
}

export function capTabsForDisplay(runs: DynamicWorkflowRun[], maxTabs: number) {
  const cap = Math.max(0, Math.trunc(maxTabs))
  return { runs: runs.slice(0, cap), overflow: Math.max(0, runs.length - cap) }
}

export function tabLabel(workflowName: string, runId: string) {
  return `${workflowName}#${runId.slice(-4)}`
}

export function formatDuration(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`
}
