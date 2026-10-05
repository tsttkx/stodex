import { Context } from "effect"
import type { InstanceContext } from "@/project/instance-context"
import type { WorkspaceV2 } from "@stodex-ai/core/workspace"

export const InstanceRef = Context.Reference<InstanceContext | undefined>("~stodex/InstanceRef", {
  defaultValue: () => undefined,
})

export const WorkspaceRef = Context.Reference<WorkspaceV2.ID | undefined>("~stodex/WorkspaceRef", {
  defaultValue: () => undefined,
})
