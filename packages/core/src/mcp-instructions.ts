export * as MCPInstructions from "./mcp-instructions"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"

export type Server = {
  readonly name: string
  readonly instructions?: string
}

export interface Interface {
  readonly list: (sessionID?: SessionSchema.ID) => Effect.Effect<readonly Server[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/MCPInstructions") {}

export const emptyLayer = Layer.succeed(Service, Service.of({ list: () => Effect.succeed([]) }))

export const node = makeLocationNode({ service: Service, layer: emptyLayer, deps: [] })
