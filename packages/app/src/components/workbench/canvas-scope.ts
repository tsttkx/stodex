import type { DynamicWorkflowRunProgress, WorkbenchSummary } from "@stodex-ai/sdk/v2"

/** Resuming reuses the run ID but starts a new attempt; archival only changes updatedAt. */
export function canvasRunSeenKey(run: Pick<DynamicWorkflowRunProgress, "runId" | "startedAt">) {
  return `run:${run.runId}:${run.startedAt}`
}

/** Shared templates remain global; the conversation rail shows only this conversation's activity. */
export function conversationCanvasScope(items: WorkbenchSummary[], runs: DynamicWorkflowRunProgress[], sessionID?: string) {
  if (!sessionID) return { items: [], runs: [] }
  const scopedRuns = runs.filter(run => run.hostSessionID === sessionID || run.canvas?.conversationID === sessionID)
  const used = new Set(scopedRuns.flatMap(run => run.canvas ? [run.canvas.itemID] : []))
  return {
    items: items.filter(item => item.sourceSessionID === sessionID || used.has(item.id)),
    runs: scopedRuns,
  }
}

/** Keep run IDs distinct while grouping their activity under the owning workflow. */
export function canvasRunGroups(runs: DynamicWorkflowRunProgress[]) {
  const groups = new Map<string, DynamicWorkflowRunProgress[]>()
  for (const run of runs.toSorted((left, right) => Number(right.updatedAt) - Number(left.updatedAt))) {
    if (!run.canvas) continue
    const entries = groups.get(run.canvas.itemID)
    if (entries) entries.push(run)
    if (!entries) groups.set(run.canvas.itemID, [run])
  }
  return groups
}
