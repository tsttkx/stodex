export * as RevertHistory from "./revert-history"

import { and, asc, eq, inArray, isNull, isNotNull, ne, or, sql } from "drizzle-orm"
import { DateTime, Effect, Option, Schema } from "effect"
import { Revert } from "@stodex-ai/schema/revert"
import { Prompt } from "./prompt"
import { Delivery } from "@stodex-ai/schema/session-input"
import { EventTable } from "../event/sql"
import { SessionEvent } from "./event"
import { MessageID, PartID } from "../v1/session"
import type { Database } from "../database/database"
import { SessionSchema } from "./schema"
import { SessionMessage } from "./message"
import { LegacySessionHistory } from "./legacy-history"
import { MessageTable, PartTable, SessionInputTable, SessionMessageTable, SessionTable } from "./sql"
import { SessionContextEpoch } from "./context-epoch"

export class Conflict extends Schema.TaggedErrorClass<Conflict>()("Session.RevertConflict", {
  message: Schema.String,
}) {}

export const pending = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .select({ id: SessionInputTable.id })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
      ),
    )
    .get()
    .pipe(Effect.orDie)

/** This is the same legacy prefix / native aggregate ordering used by Session history. */
export const load = Effect.fn("RevertHistory.load")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const legacy = yield* LegacySessionHistory.load(db, sessionID).pipe(Effect.orDie)
  const native = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return {
    legacy,
    native,
    ids: [...legacy.map((entry) => SessionMessage.ID.make(entry.info.id)), ...native.map((entry) => entry.id)],
  }
})

/** Upgrade the read projection only; historical events and stored boundaries remain untouched. */
export const project = Effect.fn("RevertHistory.project")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  revert: Revert.State | null,
) {
  if (!revert) return revert
  if (revert.boundary && revert.messageIDs)
    return revert.revision === undefined ? { ...revert, revision: summaryScope(revert) } : revert
  const history = yield* load(db, sessionID)
  const stages = yield* db
    .select()
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, sessionID),
        inArray(EventTable.type, [
          "session.next.revert.staged.1",
          "session.next.revert.cleared.1",
          "session.next.revert.committed.1",
          "session.updated.1",
          "message.updated.1",
          "message.part.updated.1",
        ]),
      ),
    )
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
  const creations = new Map<string, number>()
  for (const event of stages) {
    if (event.type !== "message.updated.1" && event.type !== "message.part.updated.1") continue
    const entry = Option.getOrUndefined(
      Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(
        event.type === "message.updated.1" ? event.data.info : event.data.part,
      ),
    )
    if (entry && !creations.has(entry.id)) creations.set(entry.id, event.seq)
  }
  const stage = stages.reduce<{ scope?: string; seq?: number; time?: number; boundary?: "before" | "after" }>(
    (previous, event) => {
      if (event.type === "message.updated.1" || event.type === "message.part.updated.1") return previous
      const legacy = event.type === "session.updated.1"
      const info = legacy
        ? Option.getOrUndefined(
            Schema.decodeUnknownOption(
              Schema.Struct({
                revert: Schema.NullOr(Revert.State).pipe(Schema.optional),
                time: Schema.Struct({ updated: Schema.Number }),
              }),
            )(event.data.info),
          )
        : undefined
      const state = legacy
        ? info?.revert
        : Option.getOrUndefined(Schema.decodeUnknownOption(Revert.State)(event.data.revert))
      const scope = summaryScope(state)
      if (legacy && previous.scope === scope) return previous
      return {
        scope,
        boundary: legacy ? "before" : "after",
        seq: event.seq,
        time: legacy ? info?.time.updated : typeof event.data.timestamp === "number" ? event.data.timestamp : undefined,
      }
    },
    {},
  )
  const cutoff = stage.scope === summaryScope(revert) ? stage : undefined
  const ids =
    cutoff?.seq === undefined
      ? history.ids
      : [
          ...history.legacy
            .filter((entry) =>
              creations.has(entry.info.id)
                ? creations.get(entry.info.id)! <= cutoff.seq!
                : cutoff.time === undefined || entry.info.time.created <= cutoff.time,
            )
            .map((entry) => SessionMessage.ID.make(entry.info.id)),
          ...history.native.filter((entry) => entry.seq <= cutoff.seq!).map((entry) => entry.id),
        ]
  const index = ids.indexOf(revert.messageID)
  // Keep an unresolved historical state visible for diagnosis instead of inventing its origin.
  if (index < 0) return revert
  const boundary =
    revert.boundary ??
    cutoff?.boundary ??
    (history.native.some((row) => row.id === revert.messageID) ? "after" : "before")
  const parts = revert.partID
    ? history.legacy
        .find((entry) => String(entry.info.id) === revert.messageID)
        ?.parts.filter(
          (part) => cutoff?.seq === undefined || !creations.has(part.id) || creations.get(part.id)! <= cutoff.seq,
        )
    : undefined
  const partIndex = parts?.findIndex((part) => part.id === revert.partID) ?? -1
  return {
    ...revert,
    // Legacy patches persist this projection; keep its scope stable when boundary becomes explicit.
    revision: revert.revision ?? summaryScope(revert),
    boundary,
    messageIDs: revert.messageIDs ?? ids.slice(index + (revert.partID || boundary === "after" ? 1 : 0)),
    ...(parts && partIndex >= 0 && !revert.partIDs ? { partIDs: parts.slice(partIndex).map((part) => part.id) } : {}),
  }
})

/** Keep the stored summary scope and its visible projection together for one history read. */
export const observe = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const row = yield* db.select({ revert: SessionTable.revert }).from(SessionTable)
    .where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
  const raw = row?.revert ?? null
  return { raw, projected: yield* project(db, sessionID, raw) }
})

/** Freeze imported pre-upgrade boundaries before admitting or projecting new history. */
export const freeze = Effect.fn("RevertHistory.freeze")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ revert: SessionTable.revert })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row?.revert || row.revert.messageIDs) return
  const projected = yield* project(db, sessionID, row.revert)
  if (!projected?.messageIDs) return
  // Freeze only the tail; preserve raw scope and historical empty-revision continuation events.
  yield* db
    .update(SessionTable)
    .set({
      revert: {
        ...row.revert,
        messageIDs: projected.messageIDs,
        ...(projected.partIDs ? { partIDs: projected.partIDs } : {}),
      },
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

/** A scope must remain stable when internal notifications append to an old staged history. */
export const summaryScope = (revert: Revert.State | null | undefined) =>
  revert
    ? (revert.revision ??
      JSON.stringify([revert.messageID, revert.partID ?? null, revert.boundary ?? null, revert.snapshot ?? null]))
    : undefined

const summaryOwner = sql<string>`json_extract(${SessionMessageTable.data}, '$.metadata.revertContext.sessionID')`
const summaryRevision = sql<string>`json_extract(${SessionMessageTable.data}, '$.metadata.revertContext.scope')`

export const visibleSummary = (sessionID: SessionSchema.ID, revert: Revert.State | null | undefined) =>
  or(
    ne(SessionMessageTable.type, "compaction"),
    isNull(summaryOwner),
    ne(summaryOwner, sessionID),
    summaryScope(revert) === undefined ? undefined : eq(summaryRevision, summaryScope(revert)!),
  )

export const scopedSummaries = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        eq(summaryOwner, sessionID),
        isNotNull(summaryRevision),
      ),
    )
    .all()
    .pipe(Effect.orDie)

/** Replayed stage/clear events remove summaries made from the old staged view, never notifications. */
export const discardSummaries = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .delete(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        eq(summaryOwner, sessionID),
        isNotNull(summaryRevision),
      ),
    )
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

/** Called only inside the durable event's transaction. Receipts survive transcript removal. */
export const commit = Effect.fn("RevertHistory.commit")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  timestamp: DateTime.Utc,
  revision?: string,
) {
  const session = yield* db
    .select({ revert: SessionTable.revert, metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (session?.metadata?.revertPreparation)
    return yield* Effect.die(new Conflict({ message: "File restoration must finish before continuing" }))
  const revert = session?.revert
  if (!revert) return
  if (
    revision !== undefined &&
    revision !== summaryScope(revert) &&
    !(revision === "" && revert.revision === undefined)
  )
    return yield* Effect.die(new Conflict({ message: "The staged conversation boundary changed" }))
  // A real continuation makes only this staged view's summaries permanent.
  yield* db
    .update(SessionMessageTable)
    .set({ data: sql`json_remove(${SessionMessageTable.data}, '$.metadata.revertContext')` })
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        eq(summaryOwner, sessionID),
        eq(summaryRevision, summaryScope(revert)!),
      ),
    )
    .run()
    .pipe(Effect.orDie)
  yield* discardSummaries(db, sessionID)
  const projected = yield* project(db, sessionID, revert)
  if (!projected?.messageIDs)
    return yield* Effect.die(new Conflict({ message: "The historical revert boundary is missing" }))
  const ids = projected.messageIDs
  // Chunking avoids SQLite's parameter limit for long conversations.
  for (let offset = 0; offset < ids.length; offset += 400) {
    const group = ids.slice(offset, offset + 400)
    const legacyIDs = group.map((id) => MessageID.make(id))
    const historical = yield* db
      .select()
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          eq(SessionMessageTable.type, "user"),
          inArray(SessionMessageTable.id, group),
        ),
      )
      .all()
      .pipe(Effect.orDie)
    if (historical.length) {
      const creators = yield* db
        .select()
        .from(EventTable)
        .where(
          and(
            eq(EventTable.aggregate_id, sessionID),
            eq(EventTable.type, `${SessionEvent.Prompted.type}.${SessionEvent.Prompted.durable?.version}`),
            inArray(
              EventTable.seq,
              historical.map((row) => row.seq),
            ),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      for (const row of historical) {
        const event = creators.find((event) => event.seq === row.seq && event.data.messageID === row.id)
        if (!event) continue
        yield* db
          .insert(SessionInputTable)
          .values({
            id: row.id,
            session_id: sessionID,
            admitted_seq: row.seq,
            promoted_seq: row.seq,
            prompt: Schema.encodeSync(Prompt)(Schema.decodeUnknownSync(Prompt)(event.data.prompt)),
            delivery: Schema.decodeUnknownSync(Delivery)(event.data.delivery),
            time_created: row.time_created,
          })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
      }
    }
    yield* db
      .delete(PartTable)
      .where(and(eq(PartTable.session_id, sessionID), inArray(PartTable.message_id, legacyIDs)))
      .run()
      .pipe(Effect.orDie)
    yield* db
      .delete(MessageTable)
      .where(and(eq(MessageTable.session_id, sessionID), inArray(MessageTable.id, legacyIDs)))
      .run()
      .pipe(Effect.orDie)
    yield* db
      .delete(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), inArray(SessionMessageTable.id, group)))
      .run()
      .pipe(Effect.orDie)
  }
  const parts =
    projected.partIDs ??
    (revert.partID
      ? (yield* db
          .select({ id: PartTable.id })
          .from(PartTable)
          .where(and(eq(PartTable.session_id, sessionID), eq(PartTable.message_id, MessageID.make(revert.messageID))))
          .orderBy(asc(PartTable.id))
          .all()
          .pipe(Effect.orDie))
          .map((part) => part.id)
          .filter((id) => id >= revert.partID!)
      : [])
  for (let offset = 0; offset < parts.length; offset += 400)
    yield* db
      .delete(PartTable)
      .where(
        and(
          eq(PartTable.session_id, sessionID),
          inArray(
            PartTable.id,
            parts.slice(offset, offset + 400).map((id) => PartID.make(id)),
          ),
        ),
      )
      .run()
      .pipe(Effect.orDie)
  yield* db
    .update(SessionTable)
    .set({ revert: null, time_updated: DateTime.toEpochMillis(timestamp) })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
  yield* SessionContextEpoch.reset(db, sessionID)
})

export const preparation = (value: unknown) => Schema.decodeUnknownOption(Revert.Preparation)(value)

export const clearPreparation = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .update(SessionTable)
    .set({ metadata: sql`json_remove(coalesce(${SessionTable.metadata}, '{}'), '$.revertPreparation')` })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)
