import type { DynamicWorkflowRunProgress, WorkbenchSummary } from "@stodex-ai/sdk/v2"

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
