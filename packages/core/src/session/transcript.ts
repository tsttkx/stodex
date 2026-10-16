export * as SessionTranscript from "./transcript"

import { and, asc, eq, gt } from "drizzle-orm"
import { Context, Effect, Layer, Semaphore } from "effect"
import { mkdir, open } from "node:fs/promises"
import path from "node:path"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import { Global } from "../global"
import { SessionSchema } from "./schema"

const PAGE_SIZE = 256

export function filePath(dataDirectory: string, sessionID: string) {
  return path.join(dataDirectory, "session-transcripts", `${encodeURIComponent(sessionID)}.jsonl`)
}

type State = {
  readonly semaphore: Semaphore.Semaphore
  initialized: boolean
  sequence: number
}

export interface Interface {
  /** Returns an append-only JSONL mirror caught up through the latest durable Session event. */
  readonly path: (sessionID: SessionSchema.ID) => Effect.Effect<string>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/SessionTranscript") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const events = yield* EventV2.Service
    const global = yield* Global.Service
    const directory = path.join(global.data, "session-transcripts")
    const states = new Map<SessionSchema.ID, State>()

    const getState = (sessionID: SessionSchema.ID) => {
      const current = states.get(sessionID)
      if (current) return current
      const created = { semaphore: Semaphore.makeUnsafe(1), initialized: false, sequence: -1 }
      states.set(sessionID, created)
      return created
    }

    const sync = Effect.fn("SessionTranscript.sync")(function* (sessionID: SessionSchema.ID) {
      const state = getState(sessionID)
      return yield* state.semaphore.withPermit(
        Effect.gen(function* () {
          yield* Effect.tryPromise(() => mkdir(directory, { recursive: true, mode: 0o700 })).pipe(Effect.orDie)
          const target = filePath(global.data, sessionID)
          return yield* Effect.acquireUseRelease(
            Effect.tryPromise(() => open(target, state.initialized ? "a" : "w", 0o600)).pipe(Effect.orDie),
            (handle) =>
              Effect.gen(function* () {
                if (!state.initialized) state.sequence = -1
                while (true) {
                  const rows = yield* db
                    .select()
                    .from(EventTable)
                    .where(and(eq(EventTable.aggregate_id, sessionID), gt(EventTable.seq, state.sequence)))
                    .orderBy(asc(EventTable.seq))
                    .limit(PAGE_SIZE)
                    .all()
                    .pipe(Effect.orDie)
                  if (rows.length === 0) break
                  yield* Effect.tryPromise(() =>
                    handle.appendFile(
                      rows
                        .map((row) =>
                          JSON.stringify({
                            id: row.id,
                            type: row.type,
                            seq: row.seq,
                            aggregateID: row.aggregate_id,
                            data: row.data,
                          }),
                        )
                        .join("\n") + "\n",
                      "utf8",
                    ),
                  ).pipe(Effect.orDie)
                  state.sequence = rows.at(-1)!.seq
                  if (rows.length < PAGE_SIZE) break
                }
                state.initialized = true
                return target
              }),
            (handle) => Effect.promise(() => handle.close()).pipe(Effect.orDie),
          )
        }),
      )
    })

    const unsubscribe = yield* events.listen((event) => {
      if (!event.durable || typeof event.data !== "object" || event.data === null) return Effect.void
      const data = event.data as { readonly sessionID?: unknown }
      if (typeof data.sessionID !== "string") return Effect.void
      const sessionID = SessionSchema.ID.make(data.sessionID)
      if (!states.has(sessionID)) return Effect.void
      return sync(sessionID).pipe(Effect.asVoid)
    })
    yield* Effect.addFinalizer(() => unsubscribe)

    return Service.of({ path: sync })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, EventV2.node, Global.node] })
