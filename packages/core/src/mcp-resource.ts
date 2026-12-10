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
  /** Connection inventory is distinct from resource inventory. Tools-only
   * servers and servers with an empty catalog still exist. */
  readonly servers?: (sessionID?: SessionSchema.ID) => Effect.Effect<ReadonlyArray<string>>
  readonly list: (sessionID?: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Resource>>
  readonly read: (server: string, uri: string, sessionID?: SessionSchema.ID) => Effect.Effect<ReadResult | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/MCPResource") {}

export const emptyLayer = Layer.succeed(
  Service,
  Service.of({
    servers: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    read: () => Effect.succeed(undefined),
  }),
)

export const node = makeLocationNode({ service: Service, layer: emptyLayer, deps: [] })
