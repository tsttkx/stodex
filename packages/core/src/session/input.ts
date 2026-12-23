export * as SessionInput from "./input"

import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Admitted, Delivery } from "@stodex-ai/schema/session-input"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionInputTable, SessionMessageTable, SessionTable } from "./sql"
import { RevertHistory } from "./revert-history"
import { EventTable } from "../event/sql"

type DatabaseService = Database.Interface["db"]

export { Admitted, Delivery }

const decodePrompt = Schema.decodeUnknownSync(Prompt)
const encodePrompt = Schema.encodeSync(Prompt)

// A stop can reach the server before the corresponding HTTP prompt. Keep that
// exact ID cancelled in the durable Session log, rather than waiting for a reply.
const interrupted = (db: DatabaseService, sessionID: SessionSchema.ID, id: SessionMessage.ID) =>
  db.select({ seq: EventTable.seq }).from(EventTable).where(and(
    eq(EventTable.aggregate_id, sessionID),
    eq(EventTable.type, `${SessionEvent.PromptDecided.type}.${SessionEvent.PromptDecided.durable?.version}`),
    sql`json_extract(${EventTable.data}, '$.messageID') = ${id}`,
    sql`json_extract(${EventTable.data}, '$.decision') = 'cancel'`,
    sql`json_extract(${EventTable.data}, '$.reason') = 'Interrupted by user'`,
  )).orderBy(asc(EventTable.seq)).limit(1).get().pipe(Effect.orDie)

const fromRow = (row: typeof SessionInputTable.$inferSelect): Admitted =>
  Admitted.make({
    admittedSeq: row.admitted_seq,
    id: SessionMessage.ID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    prompt: decodePrompt(row.prompt),
    delivery: row.delivery,
    timeCreated: DateTime.makeUnsafe(row.time_created),
    ...(row.promoted_seq === null ? {} : { promotedSeq: row.promoted_seq }),
    ...(row.agent_task_id === null ? {} : { agentTaskID: row.agent_task_id }),
    ...(row.cancelled_seq === null ? {} : { cancelledSeq: row.cancelled_seq }),
    ...(row.held ? { held: true } : {}),
  })

// Resolve the indexed receipts without reading historical prompt content or
// replaying the text and tool events between admission and promotion.
export const receiptSequences = Effect.fn("SessionInput.receiptSequences")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  ids: readonly SessionMessage.ID[],
) {
  const rows = yield* db
    .select({
      id: SessionInputTable.id,
      admitted: SessionInputTable.admitted_seq,
      promoted: SessionInputTable.promoted_seq,
      cancelled: SessionInputTable.cancelled_seq,
    })
    .from(SessionInputTable)
    .where(and(eq(SessionInputTable.session_id, sessionID), inArray(SessionInputTable.id, [...ids])))
    .all()
    .pipe(Effect.orDie)
  const sequences = new Set(rows.flatMap(row => [row.admitted, row.promoted, row.cancelled].filter(seq => seq !== null)))
  // Stop may arrive before the input, leaving only its cancellation event.
  const remaining = new Set<string>(ids)
  for (const row of rows) remaining.delete(row.id)
  if (remaining.size) {
    const cancellations = yield* db.select({ seq: EventTable.seq }).from(EventTable).where(and(
      eq(EventTable.aggregate_id, sessionID),
      eq(EventTable.type, `${SessionEvent.PromptDecided.type}.${SessionEvent.PromptDecided.durable?.version}`),
      sql`json_extract(${EventTable.data}, '$.decision') = 'cancel'`,
      inArray(sql<string>`json_extract(${EventTable.data}, '$.messageID')`, [...remaining]),
    )).all().pipe(Effect.orDie)
    for (const event of cancellations) sequences.add(event.seq)
  }
  return [...sequences]
})

export const find = Effect.fn("SessionInput.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get().pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()("SessionInput.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

export const admit = Effect.fn("SessionInput.admit")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly metadata?: Record<string, unknown>
    /** Trusted internal input provenance, persisted with admission and restored on promotion. */
    readonly provenance?: Record<string, unknown>
    readonly interactive?: boolean
    readonly held?: boolean
    readonly continueRevert?: boolean
  },
) {
  const existing = yield* find(db, input.id)
  if (existing !== undefined) return existing
  const timestamp = yield* DateTime.now
  return yield* events
    .publish(
      SessionEvent.PromptAdmitted,
      {
        messageID: input.id,
        sessionID: input.sessionID,
        timestamp,
        prompt: input.prompt,
        delivery: input.delivery,
        ...(input.provenance ? { metadata: input.provenance } : {}),
        ...(input.interactive === undefined ? {} : { interactive: input.interactive }),
        ...(input.held ? { held: true } : {}),
        ...(input.continueRevert ? { continueRevert: true } : {}),
      },
      { metadata: input.metadata },
    )
    .pipe(
      Effect.flatMap((event) => {
        if (event.durable === undefined) return Effect.die("Prompt admission event is missing aggregate sequence")
        const receipt = Admitted.make({
          admittedSeq: event.durable.seq,
          id: input.id,
          sessionID: input.sessionID,
          prompt: input.prompt,
          delivery: input.delivery,
          timeCreated: timestamp,
          ...(input.held ? { held: true } : {}),
        })
        return find(db, input.id).pipe(Effect.map(stored => stored ?? receipt))
      }),
      Effect.catchDefect((defect) =>
        find(db, input.id).pipe(Effect.flatMap((stored) => (stored ? Effect.succeed(stored) : Effect.die(defect)))),
      ),
    )
})

export const projectAdmitted = Effect.fn("SessionInput.projectAdmitted")(function* (
  db: DatabaseService,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
    readonly agentTaskID?: string
    readonly held?: boolean
  },
) {
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, input.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  // Projection and cancellation publication run under the same database write
  // transaction. Either arrival order leaves no executable late input behind.
  const cancellation = input.prompt.execution?.interactive === true && !input.held && !input.agentTaskID
    ? yield* interrupted(db, input.sessionID, input.id)
    : undefined
  yield* RevertHistory.freeze(db, input.sessionID)
  const stored = yield* db
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      admitted_seq: input.admittedSeq,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      time_created: DateTime.toEpochMillis(input.timeCreated),
      agent_task_id: input.agentTaskID,
      held: input.held ?? false,
      cancelled_seq: cancellation?.seq,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectPrompted = Effect.fn("SessionInput.projectPrompted")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
    readonly promotedSeq: number
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({ promoted_seq: input.promotedSeq })
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
        eq(SessionInputTable.held, false),
      ),
    )
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (updated) {
    const stored = fromRow(updated)
    if (!matchesProjection(stored, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  const stored = yield* find(db, input.id)
  if (stored) {
    if (stored.cancelledSeq !== undefined || stored.held)
      return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    if (!matchesProjection(stored, input) || stored.promotedSeq !== input.promotedSeq)
      return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  yield* db
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      admitted_seq: input.promotedSeq,
      promoted_seq: input.promotedSeq,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .run()
    .pipe(Effect.orDie)
})

export const projectDecided = Effect.fn("SessionInput.projectDecided")(function* (
  db: DatabaseService,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID: SessionMessage.ID
    readonly decision: "release" | "cancel"
    readonly seq: number
    readonly reason?: string
  },
) {
  const existing = yield* find(db, input.messageID)
  if ((!existing || existing.sessionID !== input.sessionID) && input.decision === "cancel" &&
    input.reason === "Interrupted by user") return
  if (!existing || existing.sessionID !== input.sessionID || existing.promotedSeq !== undefined)
    return yield* Effect.die(new LifecycleConflict({ id: input.messageID }))
  if (existing.cancelledSeq !== undefined) {
    if (input.decision === "cancel") return
    return yield* Effect.die(new LifecycleConflict({ id: input.messageID }))
  }
  yield* db
    .update(SessionInputTable)
    .set(input.decision === "release" ? { held: false } : { held: false, cancelled_seq: input.seq })
    .where(
      and(
        eq(SessionInputTable.id, input.messageID),
        eq(SessionInputTable.session_id, input.sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
      ),
    )
    .run()
    .pipe(Effect.orDie)
})

export const cancelPendingInteractive = Effect.fn("SessionInput.cancelPendingInteractive")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  // Runtime close omits IDs to cancel all pending interactive inputs; an explicit
  // list keeps ordinary interruption limited to the caller's submitted inputs.
  inputIDs?: ReadonlyArray<SessionMessage.ID>,
) {
  const ids =
    inputIDs ??
    (yield* db
      .select({ id: SessionInputTable.id })
      .from(SessionInputTable)
      .where(
        and(
          eq(SessionInputTable.session_id, sessionID),
          isNull(SessionInputTable.promoted_seq),
          isNull(SessionInputTable.cancelled_seq),
          eq(SessionInputTable.held, false),
        ),
      )
      .all()
      .pipe(Effect.orDie)).map((row) => SessionMessage.ID.make(row.id))
  const cancelled = yield* Effect.forEach([...new Set(ids)], (id) =>
    Effect.gen(function* () {
      // Recheck under event publication's transaction in case promotion won the race.
      yield* events.publishComputed(
        SessionEvent.PromptDecided,
        Effect.gen(function* () {
          const current = yield* find(db, id)
          if (!current && inputIDs) {
            const session = yield* db.select({ id: SessionTable.id }).from(SessionTable)
              .where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
            if (!session || (yield* interrupted(db, sessionID, id))) return
            return { sessionID, messageID: id, timestamp: yield* DateTime.now,
              decision: "cancel" as const, reason: "Interrupted by user" }
          }
          if (
            !current ||
            current.sessionID !== sessionID ||
            current.promotedSeq !== undefined ||
            current.cancelledSeq !== undefined ||
            current.held ||
            current.agentTaskID ||
            current.prompt.execution?.interactive !== true
          )
            return
          return {
            sessionID,
            messageID: id,
            timestamp: yield* DateTime.now,
            decision: "cancel" as const,
            reason: "Interrupted by user",
          }
        }),
      )
      const current = yield* find(db, id)
      if (!current && (yield* interrupted(db, sessionID, id))) return id
      return current?.sessionID === sessionID && current.cancelledSeq !== undefined ? id : undefined
    }),
  )
  return cancelled.filter((id): id is SessionMessage.ID => id !== undefined)
})

export const hasPending = Effect.fn("SessionInput.hasPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery?: Delivery,
) {
  const row = yield* db
    .select({ id: SessionInputTable.id })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
        eq(SessionInputTable.held, false),
        delivery === undefined ? undefined : eq(SessionInputTable.delivery, delivery),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export const nextPending = Effect.fn("SessionInput.nextPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
        eq(SessionInputTable.held, false),
        eq(SessionInputTable.delivery, delivery),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

export const equivalent = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) => input.delivery === expected.delivery && matchesPrompt(input, expected)

const matchesPrompt = (input: Admitted, expected: { readonly sessionID: SessionSchema.ID; readonly prompt: Prompt }) =>
  input.sessionID === expected.sessionID &&
  JSON.stringify(encodePrompt(input.prompt)) === JSON.stringify(encodePrompt(expected.prompt))

const matchesProjection = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) =>
  equivalent(input, expected) &&
  DateTime.toEpochMillis(input.timeCreated) === DateTime.toEpochMillis(expected.timeCreated)

export const latestAdditionalDirectoryContext = Effect.fn("SessionInput.latestAdditionalDirectoryContext")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ prompt: SessionInputTable.prompt })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNotNull(SessionInputTable.promoted_seq),
        sql`json_type(${SessionInputTable.prompt}, '$.additionalDirectories') = 'array'`,
      ),
    )
    .orderBy(desc(SessionInputTable.promoted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const prompt = decodePrompt(row.prompt)
  return {
    additionalDirectories: prompt.additionalDirectories ?? [],
    additionalDirectoryInstructions: prompt.additionalDirectoryInstructions === true,
  }
})

const publish = Effect.fn("SessionInput.publish")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<typeof SessionInputTable.$inferSelect>,
) {
  for (const row of rows) {
    const id = SessionMessage.ID.make(row.id)
    // Agent and Team admissions carry trusted sender metadata. Read the
    // durable event; prompt text and process-local event metadata are not provenance.
    const admission = yield* db
      .select({ data: EventTable.data })
      .from(EventTable)
      .where(
        and(
          eq(EventTable.aggregate_id, sessionID),
          eq(EventTable.seq, row.admitted_seq),
          eq(EventTable.type, `${SessionEvent.PromptAdmitted.type}.${SessionEvent.PromptAdmitted.durable?.version}`),
        ),
      )
      .get()
      .pipe(Effect.orDie)
    const metadata =
      (id.startsWith("msg_agent_progress_") ||
        id.startsWith("msg_team_") ||
        id.startsWith("msg_cross_") ||
        id.startsWith("msg_workflow_notification_")) &&
      admission?.data.messageID === id &&
      Schema.is(Schema.Record(Schema.String, Schema.Unknown))(admission.data.metadata) &&
      Schema.is(Schema.Record(Schema.String, Schema.Unknown))(admission.data.metadata.origin) &&
      ((id.startsWith("msg_workflow_notification_") &&
        admission.data.metadata.workflowNotification === true &&
        admission.data.metadata.taskNotification === true &&
        admission.data.metadata.origin.kind === "task-notification") ||
        (id.startsWith("msg_cross_") &&
          (admission.data.metadata.origin.kind === "cross-session-message" ||
            admission.data.metadata.origin.kind === "cross-session-status")) ||
        (admission.data.metadata.ordinaryTaskProgress === true &&
          admission.data.metadata.origin.kind === "agent-message") ||
        (id.startsWith("msg_team_") &&
          ((admission.data.metadata.origin.kind === "team-message" &&
            Schema.is(Schema.Record(Schema.String, Schema.Unknown))(admission.data.metadata.teamMessage)) ||
            (["team-task", "task-notification"].includes(String(admission.data.metadata.origin.kind)) &&
              Schema.is(Schema.Record(Schema.String, Schema.Unknown))(admission.data.metadata.teamTask)))))
        ? admission.data.metadata
        : undefined
    yield* events
      .publishComputed(
        SessionEvent.Prompted,
        Effect.gen(function* () {
          const session = yield* db
            .select({ revert: SessionTable.revert, metadata: SessionTable.metadata })
            .from(SessionTable)
            .where(eq(SessionTable.id, sessionID))
            .get()
            .pipe(Effect.orDie)
          if (session?.metadata?.revertPreparation)
            return yield* Effect.die(new Error("File restoration must finish before continuing"))
          return {
            sessionID,
            timestamp: DateTime.makeUnsafe(row.time_created),
            messageID: id,
            prompt: decodePrompt(row.prompt),
            delivery: row.delivery,
            ...(metadata ? { metadata } : {}),
            ...(admission?.data.continueRevert === true && session?.revert
              ? { revertRevision: RevertHistory.summaryScope(session.revert) }
              : {}),
          }
        }),
      )
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? find(db, id).pipe(
                Effect.flatMap((stored) =>
                  stored?.promotedSeq === undefined && stored?.cancelledSeq === undefined
                    ? Effect.die(defect)
                    : Effect.void,
                ),
              )
            : Effect.die(defect),
        ),
      )
  }
  return rows.length
})

export const promoteSteerInputs = Effect.fn("SessionInput.promoteSteerInputs")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  cutoff: number,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
        eq(SessionInputTable.held, false),
        eq(SessionInputTable.delivery, "steer"),
        lte(SessionInputTable.admitted_seq, cutoff),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  yield* publish(db, events, sessionID, rows)
  const stored = yield* Effect.forEach(rows, (row) => find(db, row.id))
  return stored.filter(
    (input): input is Admitted =>
      input !== undefined && input.promotedSeq !== undefined && input.cancelledSeq === undefined,
  )
})

export const promoteSteers = Effect.fn("SessionInput.promoteSteers")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  cutoff: number,
) {
  return (yield* promoteSteerInputs(db, events, sessionID, cutoff)).length
})

export const promoteNextQueuedInput = Effect.fn("SessionInput.promoteNextQueuedInput")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
        eq(SessionInputTable.held, false),
        eq(SessionInputTable.delivery, "queue"),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return
  yield* publish(db, events, sessionID, [row])
  const stored = yield* find(db, row.id)
  return stored?.cancelledSeq === undefined && stored?.promotedSeq !== undefined ? stored : undefined
})

export const promoteNextQueued = Effect.fn("SessionInput.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  return (yield* promoteNextQueuedInput(db, events, sessionID)) !== undefined
})
