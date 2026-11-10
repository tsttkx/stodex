import { and, desc, eq, gt, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Event } from "@stodex-ai/schema/event"
import type { Database } from "../database/database"
import { EventTable } from "../event/sql"
import { SessionEvent } from "./event"
import type { SessionMessage } from "./message"
import type { SessionSchema } from "./schema"

// Only the process generating the summary can confirm live work. An unmatched
// durable start alone can also belong to an owner that was abruptly closed.
export const liveCompactions = new Map<SessionSchema.ID, {
  messageID: SessionMessage.ID
  startedAt: number
  responseLength: number
}>()

export const compactionStatus = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const running = liveCompactions.get(sessionID)
  if (running) return { state: "running" as const, ...running }
  const start = yield* db.select({
    seq: EventTable.seq,
    messageID: sql<SessionMessage.ID>`json_extract(${EventTable.data}, '$.messageID')`,
    startedAt: sql<number>`json_extract(${EventTable.data}, '$.timestamp')`,
  }).from(EventTable).where(and(
    eq(EventTable.aggregate_id, sessionID),
    eq(EventTable.type, Event.versionedType(SessionEvent.Compaction.Started.type, 1)),
  )).orderBy(desc(EventTable.seq)).limit(1).get().pipe(Effect.orDie)
  if (!start) return null
  const ended = yield* db.select({ seq: EventTable.seq }).from(EventTable).where(and(
    eq(EventTable.aggregate_id, sessionID),
    gt(EventTable.seq, start.seq),
    inArray(EventTable.type, [
      Event.versionedType(SessionEvent.Compaction.Ended.type, 1),
      Event.versionedType(SessionEvent.Compaction.Failed.type, 1),
    ]),
    sql`json_extract(${EventTable.data}, '$.messageID') = ${start.messageID}`,
  )).limit(1).get().pipe(Effect.orDie)
  if (ended) return null
  return { state: "unconfirmed" as const, messageID: start.messageID, startedAt: start.startedAt, responseLength: 0 }
})
