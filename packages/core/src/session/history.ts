import { and, asc, desc, eq, gt, gte, ne, or, notInArray, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Database } from "../database/database"
import { MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionContextEpochTable, SessionMessageTable } from "./sql"
import { RevertHistory } from "./revert-history"
import { LegacySessionHistory } from "./legacy-history"

type DatabaseService = Database.Interface["db"]

const decode = Schema.decodeUnknownEffect(SessionMessage.Message)

type Visibility = Effect.Success<ReturnType<typeof RevertHistory.observe>>

export const latestCompaction = Effect.fnUntraced(function* (
  db: DatabaseService, sessionID: SessionSchema.ID, observed?: Visibility,
) {
  const visibility = observed ?? (yield* RevertHistory.observe(db, sessionID))
  const revert = visibility.projected
  return yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        RevertHistory.visibleSummary(sessionID, visibility.raw),
        eq(SessionMessageTable.type, "compaction"),
        revert?.messageIDs?.length
          ? notInArray(SessionMessageTable.id, sql`(select value from json_each(${JSON.stringify(revert.messageIDs)}))`)
          : undefined,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
})

const messageRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  compaction: { readonly seq: number } | undefined,
  visibility: Visibility,
  baselineSeq?: number,
) {
  const revert = visibility.projected
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        RevertHistory.visibleSummary(sessionID, visibility.raw),
        revert?.messageIDs?.length
          ? notInArray(SessionMessageTable.id, sql`(select value from json_each(${JSON.stringify(revert.messageIDs)}))`)
          : undefined,
        compaction
          ? or(
              gte(SessionMessageTable.seq, compaction.seq),
              baselineSeq === undefined
                ? undefined
                : and(eq(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
            )
          : undefined,
        baselineSeq === undefined
          ? undefined
          : or(ne(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows
})

const decodeMessageRow = (row: typeof SessionMessageTable.$inferSelect) =>
  decode({ ...row.data, id: row.id, type: row.type }).pipe(
    Effect.mapError(
      () =>
        new MessageDecodeError({
          sessionID: SessionSchema.ID.make(row.session_id),
          messageID: SessionMessage.ID.make(row.id),
        }),
    ),
  )

// Blocking every newly promoted prompt can end a drain, unless an older
// assistant turn still needs to deliver tool results. Capture that boundary
// before the hooks run, without projecting the whole conversation.
export const awaitingToolResults = Effect.fn("SessionHistory.awaitingToolResults")(function* (
  db: DatabaseService, sessionID: SessionSchema.ID,
) {
  const visibility = yield* RevertHistory.observe(db, sessionID)
  const compaction = yield* latestCompaction(db, sessionID, visibility)
  const hidden = visibility.projected?.messageIDs
  const row = yield* db.select().from(SessionMessageTable).where(and(
    eq(SessionMessageTable.session_id, sessionID),
    eq(SessionMessageTable.type, "assistant"),
    compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
    hidden?.length ? notInArray(SessionMessageTable.id, sql`(select value from json_each(${JSON.stringify(hidden)}))`) : undefined,
  )).orderBy(desc(SessionMessageTable.seq)).limit(1).get().pipe(Effect.orDie)
  if (row) {
    const message = yield* decodeMessageRow(row)
    return message.type === "assistant" && message.finish === "tool-calls"
  }
  if (compaction) return false
  const legacy = yield* LegacySessionHistory.context(db, sessionID, visibility.projected)
  return legacy.findLast((message) => message.type === "assistant")?.finish === "tool-calls"
})

export const load = Effect.fn("SessionHistory.load")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const [epoch, visibility] = yield* Effect.all(
    [
      db
        .select({ baselineSeq: SessionContextEpochTable.baseline_seq })
        .from(SessionContextEpochTable)
        .where(eq(SessionContextEpochTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie),
      RevertHistory.observe(db, sessionID),
    ],
    { concurrency: "unbounded" },
  )
  const compaction = yield* latestCompaction(db, sessionID, visibility)
  const legacy = compaction ? [] : yield* LegacySessionHistory.context(db, sessionID, visibility.projected)
  return [
    ...legacy,
    ...(yield* Effect.forEach(yield* messageRows(db, sessionID, compaction, visibility, epoch?.baselineSeq), decodeMessageRow)),
  ]
})

export const loadForRunner = Effect.fn("SessionHistory.loadForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
) {
  return (yield* entriesForRunner(db, sessionID, baselineSeq)).map((entry) => entry.message)
})

export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
) {
  const visibility = yield* RevertHistory.observe(db, sessionID)
  const compaction = yield* latestCompaction(db, sessionID, visibility)
  const legacy = compaction ? [] : yield* LegacySessionHistory.context(db, sessionID, visibility.projected)
  const rows = yield* messageRows(db, sessionID, compaction, visibility, baselineSeq)
  // Legacy history is a read-only prefix, outside the durable V2 event sequence.
  return [
    ...legacy.map((message, index) => ({ seq: index - legacy.length, message })),
    ...(yield* Effect.forEach(rows, (row) =>
      decodeMessageRow(row).pipe(Effect.map((message) => ({ seq: row.seq, message }))),
    )),
  ]
})

export * as SessionHistory from "./history"
