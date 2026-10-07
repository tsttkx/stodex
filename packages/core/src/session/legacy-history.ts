export * as LegacySessionHistory from "./legacy-history"

import { and, asc, eq, notExists } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import type { Revert } from "@stodex-ai/schema/revert"
import { Database } from "../database/database"
import { SessionV1 } from "../v1/session"
import { MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { MessageTable, PartTable, SessionMessageTable, SessionTable } from "./sql"
import { RevertHistory } from "./revert-history"
import { toLLMMessages } from "./runner/to-llm-message"

/** Read legacy records on demand; never rewrite their IDs, usage, or transcript. */
export const load = Effect.fn("LegacySessionHistory.load")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const rows = yield* db
    .select()
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, sessionID),
        notExists(
          db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, MessageTable.id))),
        ),
      ),
    )
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
    .pipe(Effect.orDie)
  if (rows.length === 0) return []
  const parts = yield* db
    .select()
    .from(PartTable)
    .where(eq(PartTable.session_id, sessionID))
    .orderBy(asc(PartTable.id))
    .all()
    .pipe(Effect.orDie)
  const grouped = new Map<string, typeof parts>()
  for (const part of parts) {
    const list = grouped.get(part.message_id) ?? []
    list.push(part)
    grouped.set(part.message_id, list)
  }
  return yield* Effect.forEach(rows, (row) =>
    Schema.decodeUnknownEffect(SessionV1.WithParts)({
      info: { ...row.data, id: row.id, sessionID },
      parts: (grouped.get(row.id) ?? []).map((part) => ({ ...part.data, id: part.id, messageID: row.id, sessionID })),
    }).pipe(
      Effect.map((message) => message as SessionV1.WithParts),
      Effect.mapError(() => new MessageDecodeError({ sessionID, messageID: SessionMessage.ID.make(row.id) })),
    ),
  )
})

export const context = Effect.fn("LegacySessionHistory.context")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const session = yield* db
    .select({ revert: SessionTable.revert })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  const revert = yield* RevertHistory.project(db, sessionID, session?.revert ?? null)
  const hidden = new Set<string>(revert?.messageIDs ?? [])
  const parts = new Set(revert?.partIDs ?? [])
  const visible = (yield* load(db, sessionID))
    .filter((message) => !hidden.has(message.info.id))
    .map((message) => ({ ...message, parts: message.parts.filter((part) => !parts.has(part.id)) }))
  return yield* Effect.forEach(filterCompacted(visible.toReversed()), (message) =>
    Schema.decodeUnknownEffect(Schema.toType(SessionMessage.Message))(convert(message)).pipe(
      Effect.mapError(() => new MessageDecodeError({ sessionID, messageID: SessionMessage.ID.make(message.info.id) })),
    ),
  )
})

/** Full visible history for an independent conversation copy, including pre-compaction entries. */
export const messages = Effect.fn("LegacySessionHistory.messages")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  revert?: Revert.State | null,
) {
  const hidden = new Set<string>(revert?.messageIDs ?? [])
  const parts = new Set(revert?.partIDs ?? [])
  // Filter original part IDs before conversion: tool parts become call IDs in V2.
  const history = (yield* load(db, sessionID))
    .filter((message) => !hidden.has(message.info.id))
    .map((message) => ({ ...message, parts: message.parts.filter((part) => !parts.has(part.id)) }))
  const converted = yield* Effect.forEach(history, (message) =>
    Schema.decodeUnknownEffect(Schema.toType(SessionMessage.Message))(convert(message)).pipe(
      Effect.mapError(() => new MessageDecodeError({ sessionID, messageID: SessionMessage.ID.make(message.info.id) })),
    ),
  )
  return converted.map((message, index): SessionMessage.Message => {
    const source = history[index]!.info
    if (source.role !== "assistant" || !source.summary || !source.finish || source.error) return message
    const marker = history.findIndex((entry) => entry.info.id === source.parentID)
    const part = history[marker]?.parts.find((part) => part.type === "compaction")
    if (!part || marker >= index) return message
    const tail = part.tail_start_id ? history.findIndex((entry) => entry.info.id === part.tail_start_id) : -1
    // Preserve the visible pre-compaction transcript, but restore its actual context boundary.
    // Otherwise an independent copy silently sends all compacted history to the next provider.
    return {
      type: "compaction",
      id: message.id,
      time: message.time,
      reason: part.auto ? "auto" : "manual",
      summary: history[index]!.parts.flatMap((part) => (part.type === "text" && !part.ignored ? [part.text] : [])).join(
        "\n",
      ),
      recent: JSON.stringify({
        type: "session-memory-recent-v1",
        messages: tail >= 0 && tail < marker ? toLLMMessages(converted.slice(tail, marker)) : [],
      }),
    }
  })
})

function convert(message: SessionV1.WithParts) {
  const info = message.info
  const text = message.parts.flatMap((part) => (part.type === "text" && !part.ignored ? [part.text] : [])).join("\n")
  const base = {
    id: info.id,
    time: {
      created: DateTime.makeUnsafe(info.time.created),
      completed:
        "completed" in info.time && info.time.completed !== undefined
          ? DateTime.makeUnsafe(info.time.completed)
          : undefined,
    },
  }
  if (message.parts.some((part) => part.type === "text" && part.metadata?.memoryCommandOutput === true))
    return { ...base, type: "synthetic", sessionID: info.sessionID, text, metadata: { modelVisible: false } }
  if (info.role === "user")
    return {
      ...base,
      type: "user",
      text,
      system: info.system,
      tools: info.tools,
      files: message.parts.flatMap((part) =>
        part.type === "file" ? [{ uri: part.url, name: part.filename, mime: part.mime }] : [],
      ),
    }
  return {
    ...base,
    type: "assistant",
    agent: info.agent,
    model: { id: info.modelID, providerID: info.providerID, variant: info.variant ?? "default" },
    cost: info.cost,
    tokens: info.tokens,
    finish: info.finish,
    ...(info.error
      ? {
          error: {
            type: "unknown",
            message: "message" in info.error.data ? String(info.error.data.message) : info.error.name,
          },
        }
      : {}),
    content: message.parts.flatMap((part): unknown[] => {
      if (part.type === "text") return part.ignored ? [] : [{ type: "text", id: part.id, text: part.text }]
      if (part.type === "reasoning")
        return [{ type: "reasoning", id: part.id, text: part.text, providerMetadata: part.metadata }]
      if (part.type !== "tool") return []
      const state = part.state
      const time = state.status === "pending" ? undefined : state.time
      return [
        {
          type: "tool",
          id: part.callID,
          name: part.tool,
          time: {
            created: DateTime.makeUnsafe(time?.start ?? info.time.created),
            completed:
              time && "end" in time && typeof time.end === "number" ? DateTime.makeUnsafe(time.end) : undefined,
          },
          state:
            state.status === "pending"
              ? { status: "pending", input: state.raw }
              : state.status === "running"
                ? { status: "running", input: state.input, content: [], structured: state.metadata ?? {} }
                : state.status === "error"
                  ? {
                      status: "error",
                      input: state.input,
                      content: [],
                      structured: state.metadata ?? {},
                      error: { type: "unknown", message: state.error },
                    }
                  : {
                      status: "completed",
                      input: state.input,
                      content: [{ type: "text", text: state.output }],
                      structured: state.metadata,
                      attachments: state.attachments?.map((file) => ({
                        uri: file.url,
                        name: file.filename,
                        mime: file.mime,
                      })),
                    },
        },
      ]
    }),
  }
}
export function filterCompacted(msgs: Iterable<SessionV1.WithParts>) {
  const result = [] as SessionV1.WithParts[]
  const completed = new Set<string>()
  let retain: SessionV1.MessageID | undefined
  for (const msg of msgs) {
    result.push(msg)
    if (retain) {
      if (msg.info.id === retain) break
      continue
    }
    if (msg.info.role === "user" && completed.has(msg.info.id)) {
      const part = msg.parts.find((item): item is SessionV1.CompactionPart => item.type === "compaction")
      if (!part) continue
      if (!part.tail_start_id) break
      retain = part.tail_start_id
      if (msg.info.id === retain) break
      continue
    }
    if (msg.info.role === "user" && completed.has(msg.info.id) && msg.parts.some((part) => part.type === "compaction"))
      break
    if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error)
      completed.add(msg.info.parentID)
  }
  result.reverse()
  const compactionIndex = result.findLastIndex(
    (msg) =>
      msg.info.role === "user" &&
      msg.parts.some(
        (item): item is SessionV1.CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
      ),
  )
  const compaction = result[compactionIndex]
  const part = compaction?.parts.find(
    (item): item is SessionV1.CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
  )
  const summaryIndex = compaction
    ? result.findIndex(
        (msg, index) =>
          index > compactionIndex &&
          msg.info.role === "assistant" &&
          msg.info.summary &&
          msg.info.parentID === compaction.info.id,
      )
    : -1
  const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...result.slice(tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ]
  }
  return result
}
