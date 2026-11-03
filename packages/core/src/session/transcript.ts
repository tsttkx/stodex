export * as SessionTranscript from "./transcript"

import { and, asc, eq, gt } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Semaphore } from "effect"
import { constants, type BigIntStats } from "node:fs"
import { mkdir, open, stat, type FileHandle } from "node:fs/promises"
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
  checkpoint?: { sequence: number; file: BigIntStats }
}

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs
}

function unchanged(left: BigIntStats, right: BigIntStats) {
  return sameFile(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

const isMissing = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT"
const inspect = (target: string) => stat(target, { bigint: true }).catch((error: unknown) => {
  if (!isMissing(error)) throw error
  return undefined
})
const io = <A>(run: () => Promise<A>) => Effect.tryPromise(run).pipe(Effect.orDie)

// A new host trusts the database, not the old mirror or its timestamps. Compare
// one canonical page at a time; an intact prefix is never rewritten.
async function reconcilePage(handle: FileHandle, page: Buffer, offset: number, existing: number) {
  const length = Math.max(0, Math.min(page.length, existing - offset))
  let verified = 0
  if (length) {
    const current = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const result = await handle.read(current, read, length - read, offset + read)
      if (result.bytesRead === 0) break
      read += result.bytesRead
    }
    if (read === length && current.equals(page.subarray(0, length))) verified = length
  }
  if (verified === page.length) return false
  let written = verified
  while (written < page.length) {
    const result = await handle.write(page, written, page.length - written, offset + written)
    if (!result.bytesWritten) throw new Error("Session transcript write made no progress")
    written += result.bytesWritten
  }
  return true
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
      const created: State = { semaphore: Semaphore.makeUnsafe(1) }
      states.set(sessionID, created)
      return created
    }

    const page = (sessionID: SessionSchema.ID, sequence: number) => db
      .select()
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, sessionID), gt(EventTable.seq, sequence)))
      .orderBy(asc(EventTable.seq))
      .limit(PAGE_SIZE)
      .all()
      .pipe(Effect.orDie)

    const sync = Effect.fn("SessionTranscript.sync")(function* (sessionID: SessionSchema.ID) {
      const state = getState(sessionID)
      const target = filePath(global.data, sessionID)
      return yield* state.semaphore.withPermit(
        Effect.gen(function* () {
          // If the path is exchanged during a write, retry against the new file once.
          for (let attempt = 0; attempt < 2; attempt++) {
            const checkpoint = state.checkpoint
            const pending = checkpoint ? yield* page(sessionID, checkpoint.sequence) : undefined
            if (checkpoint && pending?.length === 0) {
              const current = yield* io(() => inspect(target))
              if (current && unchanged(current, checkpoint.file)) return target
              state.checkpoint = undefined
              continue
            }

            // Windows grants an append handle no truncate rights. Use explicit
            // positions for restart reconciliation; only a live checkpoint appends.
            const mode = checkpoint ? "a" : constants.O_RDWR | constants.O_CREAT
            const written = yield* Effect.acquireUseRelease(
              io(() => open(target, mode, 0o600).catch(async (error: unknown) => {
                if (!isMissing(error)) throw error
                await mkdir(directory, { recursive: true, mode: 0o700 })
                return open(target, mode, 0o600)
              })),
              (handle) => Effect.gen(function* () {
                const opened = yield* io(() => handle.stat({ bigint: true }))
                if (checkpoint && !unchanged(opened, checkpoint.file)) return
                let sequence = checkpoint?.sequence ?? -1
                let size = checkpoint ? Number(opened.size) : 0
                let matched = !checkpoint
                let rows = pending ?? (yield* page(sessionID, sequence))
                while (rows.length) {
                  const text = rows.map((row) => JSON.stringify({
                    id: row.id,
                    type: row.type,
                    seq: row.seq,
                    aggregateID: row.aggregate_id,
                    data: row.data,
                  })).join("\n") + "\n"
                  const bytes = Buffer.from(text)
                  if (!checkpoint) {
                    const changed = yield* io(() => reconcilePage(handle, bytes, size, Number(opened.size)))
                    if (changed) matched = false
                  } else {
                    yield* io(() => handle.appendFile(bytes))
                  }
                  sequence = rows.at(-1)!.seq
                  size += bytes.length
                  if (rows.length < PAGE_SIZE) break
                  rows = yield* page(sessionID, sequence)
                }
                if (!checkpoint && opened.size > BigInt(size)) {
                  yield* io(() => handle.truncate(size))
                  matched = false
                }
                return { sequence, opened, size: BigInt(size), matched }
              }),
              (handle) => io(() => handle.close()),
            )
            if (written) {
              // Windows may finalize timestamps only after the write handle closes.
              const file = yield* io(() => inspect(target))
              if (file && sameFile(file, written.opened) && file.size === written.size &&
                (!written.matched || unchanged(file, written.opened))) {
                state.checkpoint = { sequence: written.sequence, file }
                return target
              }
            }
            state.checkpoint = undefined
          }
          return yield* Effect.die(new Error("Session transcript changed while writing: " + target))
        }).pipe(Effect.onExit((exit) => Effect.sync(() => {
          // A partial append or cancellation must rebuild from durable events on retry.
          if (Exit.isFailure(exit)) state.checkpoint = undefined
        }))),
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
