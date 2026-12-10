import { Context } from "effect"

export const VisualWorkflowLaunch = Context.Reference<boolean>("@stodex/VisualWorkflowLaunch", {
  defaultValue: () => false,
})

export type CanvasAdmission = { runId: string; accept: () => Promise<void> }
export const CanvasLaunchAdmission = Context.Reference<CanvasAdmission | undefined>("@stodex/CanvasLaunchAdmission", {
  defaultValue: () => undefined,
})
