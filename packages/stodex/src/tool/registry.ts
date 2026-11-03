import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import type { Agent } from "../agent/agent"
import { ProviderV2 } from "@stodex-ai/core/provider"
import type { ModelV2 } from "@stodex-ai/core/model"
import type { PermissionV1 } from "@stodex-ai/core/v1/permission"
import type { Tool } from "./tool"
import type { TaskTool } from "./task"
import type { ReadTool } from "./read"
import type { WorkflowTool } from "./workflow"
import { Context, Effect } from "effect"

export function webSearchEnabled(providerID: ProviderV2.ID, flags = { exa: false, parallel: false }) {
  return providerID === ProviderV2.ID.stodex || flags.exa || flags.parallel
}

type TaskDef = Tool.InferDef<typeof TaskTool>
type ReadDef = Tool.InferDef<typeof ReadTool>

export interface Interface {
  readonly ids: () => Effect.Effect<string[]>
  readonly all: () => Effect.Effect<Tool.Def[]>
  readonly named: () => Effect.Effect<{ task: TaskDef; read: ReadDef; workflow: Tool.InferDef<typeof WorkflowTool> }>
  readonly tools: (model: {
    providerID: ProviderV2.ID
    modelID: ModelV2.ID
    agent: Agent.Info
    permission?: PermissionV1.Ruleset
    memoryInternal?: string
  }) => Effect.Effect<Tool.Def[]>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/ToolRegistry") {}

export const node = LayerNode.deferred({
  service: Service,
  load: async () => {
    const { node } = await import("./registry-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({
      ids: (...args) => service.pipe(Effect.flatMap((value) => value.ids(...args))),
      all: (...args) => service.pipe(Effect.flatMap((value) => value.all(...args))),
      named: (...args) => service.pipe(Effect.flatMap((value) => value.named(...args))),
      tools: (...args) => service.pipe(Effect.flatMap((value) => value.tools(...args))),
    }),
  deps: [LocationServiceMap.node],
})

export * as ToolRegistry from "./registry"
