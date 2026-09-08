export * as MCPResource from "./mcp-resource"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"

export type Resource = {
  readonly server: string
  readonly uri: string
  readonly name: string
  readonly description?: string
}

export type Content =
  | { readonly uri: string; readonly mimeType?: string; readonly text: string }
  | { readonly uri: string; readonly mimeType?: string; readonly blob: string }

export type ReadResult = { readonly contents: ReadonlyArray<Content> }

export interface Interface {
  readonly list: (sessionID?: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Resource>>
  readonly read: (server: string, uri: string, sessionID?: SessionSchema.ID) => Effect.Effect<ReadResult | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/MCPResource") {}

export const emptyLayer = Layer.succeed(
  Service,
  Service.of({
    list: () => Effect.succeed([]),
    read: () => Effect.succeed(undefined),
  }),
)

export const node = makeLocationNode({ service: Service, layer: emptyLayer, deps: [] })
