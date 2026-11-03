import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import type { SessionV1 } from "@stodex-ai/core/v1/session"
import type { LLM } from "./llm"
import type { SessionID } from "./schema"
import type { Provider } from "@/provider/provider"
import { Context, Effect } from "effect"

export type Result = "compact" | "stop" | "continue"

export interface Handle {
  readonly message: SessionV1.Assistant
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
  ) => Effect.Effect<SessionV1.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: SessionV1.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
}

type Input = {
  assistantMessage: SessionV1.Assistant
  sessionID: SessionID
  model: Provider.Model
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/SessionProcessor") {}

export const node = LayerNode.deferred({
  service: Service,
  load: async () => {
    const { node } = await import("./processor-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({
      create: (...args) => service.pipe(Effect.flatMap((value) => value.create(...args))),
    }),
  deps: [LocationServiceMap.node],
})

export * as SessionProcessor from "./processor"
