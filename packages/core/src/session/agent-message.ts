export * as AgentMessage from "./agent-message"

import { and, eq, sql } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import type { AgentV2 } from "../agent"
import { SessionAgentTask } from "./agent-task"
import { SessionEvent } from "./event"
import { fromRow } from "./info"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionTable } from "./sql"

type DB = Database.Interface["db"]
export type Sender = {
  readonly sessionID: SessionSchema.ID
  readonly agent: AgentV2.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly toolCallID: string
}
export type Resolved = {
  readonly owner: SessionSchema.Info
  readonly target: SessionSchema.Info
  readonly task?: SessionAgentTask.Task
}

/** Resolve the durable conversation registry, including stopped agents' original identities. */
export const resolve = Effect.fn("AgentMessage.resolve")(function* (
  db: DB,
  sessionID: SessionSchema.ID,
  to: string,
): Effect.fn.Return<Resolved, SessionAgentTask.Conflict> {
  const rootID = yield* SessionAgentTask.ordinaryRoot(db, sessionID)
  const candidates = yield* SessionAgentTask.members(db, rootID)
  const byID = candidates.find((task) => task.childID === to)
  const named = candidates.filter((task) => task.query.name === to)
  if (!byID && to !== "main" && to !== rootID && named.length > 1)
    return yield* new SessionAgentTask.Conflict({ reason: `Agent name '${to}' is ambiguous; use its agent ID` })
  const task = to === "main" || to === rootID ? undefined : (byID ?? named[0])
  const targetID = task?.childID ?? (to === "main" || to === rootID ? rootID : undefined)
  if (!targetID)
    return yield* new SessionAgentTask.Conflict({
      reason: `Unknown agent '${to}' in this conversation. Use main, an agent name, or its agent ID`,
    })
  if (targetID === sessionID)
    return yield* new SessionAgentTask.Conflict({
      reason: "Continue your current task directly instead of messaging yourself",
    })
  if ((yield* SessionAgentTask.ordinaryRoot(db, targetID)) !== rootID)
    return yield* new SessionAgentTask.Conflict({ reason: "Agent is outside this conversation" })
  const target = yield* db.select().from(SessionTable).where(eq(SessionTable.id, targetID)).get().pipe(Effect.orDie)
  const owner = task
    ? yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, task.source.parentSessionID))
        .get()
        .pipe(Effect.orDie)
    : target
  if (!target || !owner) return yield* new SessionAgentTask.Conflict({ reason: "Agent session is unavailable" })
  return { target: fromRow(target), owner: fromRow(owner), ...(task ? { task } : {}) }
})

export const roster = Effect.fn("AgentMessage.roster")(function* (db: DB, sessionID: SessionSchema.ID) {
  const rootID = yield* SessionAgentTask.ordinaryRoot(db, sessionID).pipe(
    Effect.catchTag("SessionAgentTask.Conflict", () => Effect.succeed(undefined)),
  )
  if (!rootID) return ""
  const tasks = yield* SessionAgentTask.members(db, rootID)
  return [
    ...(rootID === sessionID ? [] : [`- main: ${rootID}`]),
    ...tasks
      .filter((task) => task.childID !== sessionID && task.query.name?.trim())
      .map((task) => `- ${task.query.name}: ${task.childID}`),
  ].join("\n")
})

export const validateSender = Effect.fn("AgentMessage.validateSender")(function* (db: DB, input: Sender) {
  yield* SessionAgentTask.ordinaryRoot(db, input.sessionID)
  const source = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, input.assistantMessageID),
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`json_extract(${SessionMessageTable.data}, '$.agent') = ${input.agent}`,
        sql`exists (select 1 from json_each(${SessionMessageTable.data}, '$.content') part
      where json_extract(part.value, '$.type') = 'tool'
        and json_extract(part.value, '$.name') = 'SendMessage'
        and json_extract(part.value, '$.id') = ${input.toolCallID})`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!source)
    return yield* new SessionAgentTask.Conflict({ reason: "Message source is not this agent's SendMessage invocation" })
})

/** Main has no Task owner; admit once and let the caller issue an advisory wake. */
export const admitMain = Effect.fn("AgentMessage.admitMain")(function* (
  db: DB,
  events: EventV2.Interface,
  input: Sender & { readonly targetSessionID: SessionSchema.ID; readonly message: string; readonly summary?: string },
) {
  yield* validateSender(db, input)
  const resolved = yield* resolve(db, input.sessionID, input.targetSessionID)
  if (resolved.task)
    return yield* new SessionAgentTask.Conflict({ reason: "Child messages require their Task execution owner" })
  const id = SessionAgentTask.messageInputID(input)
  const existing = yield* SessionInput.find(db, id)
  const admitted = existing
    ? yield* db
        .select({ taskID: sql<string | null>`json_extract(${EventTable.data}, '$.metadata.origin.taskID')` })
        .from(EventTable)
        .where(and(eq(EventTable.aggregate_id, existing.sessionID), eq(EventTable.seq, existing.admittedSeq)))
        .get()
        .pipe(Effect.orDie)
    : undefined
  // A retry keeps the original sender identity even if that agent has since resumed.
  const sender = admitted?.taskID
    ? yield* SessionAgentTask.get(db, admitted.taskID)
    : yield* SessionAgentTask.latest(db, input.sessionID)
  if (!sender || sender.childID !== input.sessionID)
    return yield* new SessionAgentTask.Conflict({ reason: "Main messaging requires an ordinary agent sender" })
  const validate = Effect.gen(function* () {
    yield* validateSender(db, input)
    if (
      yield* SessionAgentTask.findSource(db, {
        parentSessionID: input.targetSessionID,
        senderSessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        toolCallID: input.toolCallID,
      })
    )
      return yield* new SessionAgentTask.Conflict({ reason: "Message source was already delivered to another agent" })
  })
  yield* validate
  // Preserve the existing trusted display envelope at the durable inbox boundary.
  const prompt = Prompt.make({
    text: `<agent-message>\n${JSON.stringify({ from: { agentId: input.sessionID, taskID: sender.taskID, name: sender.name }, ...(input.summary === undefined ? {} : { summary: input.summary }), message: input.message })}\n</agent-message>`,
  })
  const expected = { sessionID: input.targetSessionID, messageID: id, prompt, delivery: "steer" as const }
  if (existing && !SessionInput.equivalent(existing, expected))
    return yield* new SessionAgentTask.Conflict({
      reason: "Message source was already used for different content or recipient",
    })
  if (!existing) {
    const metadata = {
      ordinaryTaskProgress: true,
      origin: {
        kind: "agent-message",
        taskID: sender.taskID,
        sessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        toolCallID: input.toolCallID,
      },
    }
    yield* events
      .publish(
        SessionEvent.PromptAdmitted,
        {
          sessionID: input.targetSessionID,
          messageID: id,
          timestamp: yield* DateTime.now,
          prompt,
          delivery: "steer",
          metadata,
        },
        {
          metadata,
          commit: () => validate.pipe(Effect.asVoid, Effect.orDie),
        },
      )
      .pipe(
        Effect.catchDefect((error) =>
          Effect.gen(function* () {
            const saved = yield* SessionInput.find(db, id)
            if (saved && SessionInput.equivalent(saved, expected)) return
            return yield* error instanceof SessionAgentTask.Conflict ? Effect.fail(error) : Effect.die(error)
          }),
        ),
      )
  }
  return { inputID: id, status: "queued" as const, agentId: input.targetSessionID }
})
