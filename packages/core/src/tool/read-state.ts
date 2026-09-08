export * as ReadState from "./read-state"

import { Effect, Layer, Context } from "effect"
import type { AgentV2 } from "../agent"
import type { SessionSchema } from "../session/schema"
import { makeLocationNode } from "../effect/app-node"

export type Entry = {
  readonly content: string
  readonly timestamp: number
  readonly offset?: number
  readonly limit?: number
  readonly isPartialView: boolean
}

export interface Interface {
  readonly get: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: AgentV2.ID
    readonly path: string
  }) => Effect.Effect<Entry | undefined>
  readonly set: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: AgentV2.ID
    readonly path: string
    readonly content: string
    readonly timestamp: number
    readonly offset?: number
    readonly limit?: number
    readonly isPartialView: boolean
  }) => Effect.Effect<void>
  readonly remove: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: AgentV2.ID
    readonly path: string
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/ReadState") {}

const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const entries = new Map<string, Entry>()
    const key = (input: { sessionID: SessionSchema.ID; agent: AgentV2.ID; path: string }) =>
      `${input.sessionID}\u0000${input.agent}\u0000${input.path}`
    const get = Effect.fn("ReadState.get")((input: Parameters<Interface["get"]>[0]) =>
      Effect.sync(() => entries.get(key(input))),
    )
    const set = Effect.fn("ReadState.set")((input: Parameters<Interface["set"]>[0]) =>
      Effect.sync(() => {
        entries.set(key(input), {
          content: input.content,
          timestamp: input.timestamp,
          ...(input.offset === undefined ? {} : { offset: input.offset }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          isPartialView: input.isPartialView,
        })
      }),
    )
    const remove = Effect.fn("ReadState.remove")((input: Parameters<Interface["remove"]>[0]) =>
      Effect.sync(() => {
        entries.delete(key(input))
      }),
    )
    return Service.of({ get, set, remove })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
