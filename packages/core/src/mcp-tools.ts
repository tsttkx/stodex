export * as MCPTools from "./mcp-tools"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"
import { Tool } from "./tool/tool"
import type { AgentV2 } from "./agent"

export interface Interface {
  readonly prepare?: (input: {
    readonly sessionID: SessionSchema.ID
    readonly parentID?: SessionSchema.ID
    readonly definition?: AgentV2.Info
    readonly interactive: boolean
  }) => Effect.Effect<{ readonly notices: ReadonlyArray<string>; readonly additionalTools: ReadonlyArray<string> }>
  readonly waitForServers?: (sessionID: SessionSchema.ID, names?: readonly string[]) => Effect.Effect<boolean>
  readonly release?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly list: (sessionID?: SessionSchema.ID) => Effect.Effect<ReadonlyMap<string, Tool.AnyTool>>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/MCPTools") {}

/** Ends when this query completes or is interrupted, including the gaps between its tool calls. */
export const QuerySignal = Context.Reference<AbortSignal | undefined>("@stodex/v2/MCPTools/QuerySignal", {
  defaultValue: () => undefined,
})

export function withQuerySignal<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    controller => Effect.provideService(effect, QuerySignal, controller.signal),
    controller => Effect.sync(() => controller.abort()),
  )
}

export const emptyLayer = Layer.succeed(Service, Service.of({ list: () => Effect.succeed(new Map()) }))

export const node = makeLocationNode({ service: Service, layer: emptyLayer, deps: [] })
