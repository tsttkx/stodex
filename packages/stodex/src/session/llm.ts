import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import type { PermissionV1 } from "@stodex-ai/core/v1/permission"
import type { SessionV1 } from "@stodex-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { Context, Effect, Stream } from "effect"
import type { ModelMessage, Tool } from "ai"
import type { LLMEvent } from "@stodex-ai/llm"
import type { Workbench } from "@stodex-ai/schema/workbench"
import type { Agent } from "@/agent/agent"
export { hasToolCalls } from "./llm/tool-calls"

export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX

export type StreamInput = {
  user: SessionV1.User
  sessionID: string
  parentSessionID?: string
  priority?: "foreground" | "background"
  model: Provider.Model
  agent: Agent.Info
  permission?: PermissionV1.Ruleset
  system: string[]
  messages: ModelMessage[]
  small?: boolean
  tools: Record<string, Tool>
  retries?: number
  maxOutputTokens?: number
  sampling?: Workbench.Sampling
  toolChoice?: "auto" | "required" | "none"
  abort?: AbortSignal
}

export type StreamRequest = Omit<StreamInput, "abort"> & {
  abort: AbortSignal
}

export interface Interface {
  readonly stream: (input: StreamInput) => Stream.Stream<LLMEvent, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/LLM") {}

export const use = serviceUse(Service)

export const node = LayerNode.deferred({
  service: Service,
  load: async () => {
    const { node } = await import("./llm-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({ stream: (input) => Stream.unwrap(service.pipe(Effect.map((value) => value.stream(input)))) }),
  deps: [LocationServiceMap.node],
})

export * as LLM from "./llm"
