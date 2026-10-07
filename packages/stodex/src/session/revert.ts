import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Effect, Layer, Context, Schema, Option } from "effect"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { stage, clear, commit } from "@stodex-ai/core/session/revert"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { RevertHistory } from "@stodex-ai/core/session/revert-history"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Snapshot } from "../snapshot"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { SessionRunState } from "./run-state"

export const RevertInput = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
  partID: Schema.optional(PartID),
  files: Schema.optional(Schema.Boolean),
})
export type RevertInput = Schema.Schema.Type<typeof RevertInput>

export interface Interface {
  readonly revert: (input: RevertInput) => Effect.Effect<Session.Info, Session.BusyError | Snapshot.RestoreError>
  readonly unrevert: (input: {
    sessionID: SessionID
  }) => Effect.Effect<Session.Info, Session.BusyError | Snapshot.RestoreError>
  readonly cleanup: (session: Session.Info) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/SessionRevert") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const database = yield* Database.Service
    const events = yield* EventV2Bridge.Service
    const state = yield* SessionRunState.Service

    const revert = Effect.fn("SessionRevert.revert")(function* (input: RevertInput) {
      yield* state.assertNotBusy(input.sessionID)
      const all = yield* sessions.messages({ sessionID: input.sessionID }).pipe(Effect.orDie)
      let lastUser: SessionV1.User | undefined
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)

      let rev: Session.Info["revert"]
      for (const msg of all) {
        if (msg.info.role === "user") lastUser = msg.info
        const remaining = []
        for (const part of msg.parts) {
          if (rev) {
            continue
          }

          if (!rev) {
            if ((String(msg.info.id) === input.messageID && !input.partID) || part.id === input.partID) {
              const partID = remaining.some((item) => ["text", "tool"].includes(item.type)) ? input.partID : undefined
              rev = {
                messageID: !partID && lastUser ? lastUser.id : msg.info.id,
                partID,
              }
            }
            remaining.push(part)
          }
        }
      }

      if (!input.partID) {
        const history = yield* RevertHistory.load(database.db, SessionSchema.ID.make(input.sessionID))
        const index = history.ids.findIndex((id) => String(id) === input.messageID)
        if (index < 0) return session
        const users = new Set<string>([
          ...history.legacy.filter((message) => message.info.role === "user").map((message) => message.info.id),
          ...history.native.filter((message) => message.type === "user").map((message) => message.id),
        ])
        rev = {
          messageID: MessageID.make(history.ids.slice(0, index + 1).findLast((id) => users.has(id)) ?? input.messageID),
        }
      }
      if (!rev) return session
      const current = yield* store.get(SessionSchema.ID.make(input.sessionID))
      if (!current) return session
      const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
      const request = {
        sessionID: SessionSchema.ID.make(input.sessionID),
        messageID: SessionMessage.ID.make(rev.messageID),
        boundary: "before" as const,
        partID: rev.partID,
        files: input.files !== false,
      }
      yield* (
        execution?.revert
          ? execution.revert({ ...request, action: "stage" })
          : stage({ ...request, session: current }).pipe(
              Effect.provideService(Database.Service, database),
              Effect.provideService(EventV2.Service, events),
              Effect.provide(locations.get(current.location).pipe(Layer.orDie)),
            )
      ).pipe(
        Effect.mapError(
          (error) =>
            new Snapshot.RestoreError({
              snapshot: session.revert?.snapshot ?? "",
              message: "message" in error ? String(error.message) : String(error),
            }),
        ),
      )
      return yield* sessions.get(input.sessionID).pipe(Effect.orDie)
    })

    const unrevert = Effect.fn("SessionRevert.unrevert")(function* (input: { sessionID: SessionID }) {
      yield* state.assertNotBusy(input.sessionID)
      const current = yield* store.get(SessionSchema.ID.make(input.sessionID))
      if (current) {
        const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
        yield* (
          execution?.revert
            ? execution.revert({ sessionID: current.id, action: "clear" })
            : clear(current).pipe(
                Effect.provideService(Database.Service, database),
                Effect.provideService(EventV2.Service, events),
                Effect.provide(locations.get(current.location).pipe(Layer.orDie)),
              )
        ).pipe(
          Effect.mapError(
            (error) =>
              new Snapshot.RestoreError({
                snapshot: "",
                message: "message" in error ? String(error.message) : String(error),
              }),
          ),
        )
      }
      return yield* sessions.get(input.sessionID).pipe(Effect.orDie)
    })

    const cleanup = Effect.fn("SessionRevert.cleanup")(function* (session: Session.Info) {
      if (!session.revert) return
      const current = yield* store.get(SessionSchema.ID.make(session.id))
      if (!current) return
      const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
      yield* execution?.revert
        ? execution.revert({ sessionID: current.id, action: "commit" }).pipe(Effect.orDie)
        : commit(current).pipe(Effect.provideService(EventV2.Service, events))
    })

    return Service.of({ revert, unrevert, cleanup })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Database.node,
    SessionStore.node,
    LocationServiceMap.node,
    Session.node,
    EventV2Bridge.node,
    SessionRunState.node,
  ],
})

export * as SessionRevert from "./revert"
