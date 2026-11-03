import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import { SessionCompactionEvent } from "@stodex-ai/schema/session-compaction-event"
import type { SessionV1 } from "@stodex-ai/core/v1/session"
import type { SessionID, MessageID } from "./schema"
import type { Provider } from "@/provider/provider"
import type { ProviderV2 } from "@stodex-ai/core/provider"
import type { ModelV2 } from "@stodex-ai/core/model"
import { Context, Effect } from "effect"

export const Event = SessionCompactionEvent
export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/SessionCompaction") {}

export const use = serviceUse(Service)

export const node = LayerNode.deferred({
  service: Service,
  deps: [LocationServiceMap.node],
  load: async () => {
    const { node } = await import("./compaction-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({
      isOverflow: (...args) => service.pipe(Effect.flatMap((value) => value.isOverflow(...args))),
      prune: (...args) => service.pipe(Effect.flatMap((value) => value.prune(...args))),
      process: (...args) => service.pipe(Effect.flatMap((value) => value.process(...args))),
      create: (...args) => service.pipe(Effect.flatMap((value) => value.create(...args))),
    }),
})

export * as SessionCompaction from "./compaction"
