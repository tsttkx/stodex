export * as AgentHost from "./agent-host"

import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "../effect/app-node"
import type { SessionSchema } from "./schema"

export class Error extends Schema.TaggedErrorClass<Error>()("AgentHost.Error", { message: Schema.String }) {}

/** Private, authenticated local transport. Credentials never enter Session metadata or public lists. */
export interface Connection {
  readonly sessionID: SessionSchema.ID
  readonly hostID: string
  readonly pid: number
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly directory: string
  readonly version: string
  readonly background: boolean
}

export interface Interface {
  readonly ensure: (input: { sessionID: SessionSchema.ID; directory: string }) => Effect.Effect<Connection, Error>
  readonly list: () => Effect.Effect<ReadonlyArray<Connection>, Error>
  readonly retain: (sessionID: SessionSchema.ID, background: boolean) => Effect.Effect<void, Error>
  readonly stop: (sessionID: SessionSchema.ID) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AgentHost") {}

const unavailable = Effect.fail(new Error({ message: "This host does not provide local background sessions" }))
export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(
    Service,
    Service.of({
      ensure: () => unavailable,
      list: () => unavailable,
      retain: () => unavailable,
      stop: () => unavailable,
    }),
  ),
  deps: [],
})
