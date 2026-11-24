import { Context } from "effect"

export const VisualWorkflowLaunch = Context.Reference<boolean>("@stodex/VisualWorkflowLaunch", {
  defaultValue: () => false,
})
