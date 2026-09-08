export * as MCPTools from "./mcp-tools"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"
import { Tool } from "./tool/tool"

export interface Interface {
  readonly list: (sessionID?: SessionSchema.ID) => Effect.Effect<ReadonlyMap<string, Tool.AnyTool>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/MCPTools") {}

export const emptyLayer = Layer.succeed(Service, Service.of({ list: () => Effect.succeed(new Map()) }))

export const node = makeLocationNode({ service: Service, layer: emptyLayer, deps: [] })
