export * as SessionCwd from "./cwd"

import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { SessionSchema } from "./schema"

export interface Interface {
  readonly current: (sessionID: SessionSchema.ID, fallback: string) => string
  readonly recover: (sessionID: SessionSchema.ID, fallback: string) => Effect.Effect<string, FSUtil.Error>
  readonly set: (input: {
    readonly sessionID: SessionSchema.ID
    readonly path: string
    readonly relativeTo: string
  }) => Effect.Effect<string, FSUtil.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionCwd") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const directories = new Map<SessionSchema.ID, string>()
    const current = (sessionID: SessionSchema.ID, fallback: string) =>
      directories.get(sessionID) ?? fallback.normalize("NFC")

    const recover = Effect.fn("SessionCwd.recover")(function* (sessionID: SessionSchema.ID, fallback: string) {
      const active = current(sessionID, fallback)
      const physical = yield* fs.realPath(active).pipe(Effect.catch(() => fs.realPath(fallback)))
      const normalized = physical.normalize("NFC")
      directories.set(sessionID, normalized)
      return normalized
    })

    const set = Effect.fn("SessionCwd.set")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly path: string
      readonly relativeTo: string
    }) {
      const physical = yield* fs.realPath(
        path.isAbsolute(input.path) ? input.path : path.resolve(input.relativeTo, input.path),
      )
      const normalized = physical.normalize("NFC")
      directories.set(input.sessionID, normalized)
      return normalized
    })

    return Service.of({ current, recover, set })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [FSUtil.node],
})
