export * as OrdinaryMessage from "./ordinary-message"

import { createHash } from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import type { BackgroundJob } from "../background-job"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import type { AgentV2 } from "../agent"
import { SessionAgentTask } from "./agent-task"
import { SessionEvent } from "./event"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionTable } from "./sql"

export const sendToParent = Effect.fn("OrdinaryMessage.sendToParent")(function* (
  db: Database.Interface["db"],
  events: EventV2.Interface,
  jobs: BackgroundJob.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly parentID: SessionSchema.ID
    readonly agent: AgentV2.ID
    readonly assistantMessageID: SessionMessage.ID
    readonly toolCallID: string
    readonly message: string
    readonly summary?: string
  },
) {
  const task = yield* SessionAgentTask.latest(db, input.sessionID)
  if (
    !task ||
    task.childID !== input.sessionID ||
    task.source.parentSessionID !== input.parentID ||
    task.agent !== input.agent
  )
    return yield* new SessionAgentTask.Conflict({
      reason: "Parent messaging requires this child's own ordinary Task assignment",
    })
  const id = SessionMessage.ID.make(
    `msg_agent_progress_${createHash("sha256")
      .update(JSON.stringify([input.sessionID, input.assistantMessageID, input.toolCallID]))
      .digest("hex")}`,
  )
  const prompt = Prompt.make({
    text: `<agent-message>\n${JSON.stringify({
      from: { agentId: input.sessionID, taskID: task.taskID, name: task.name },
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      message: input.message,
    })}\n</agent-message>`,
  })
  const expected = { sessionID: input.parentID, messageID: id, prompt, delivery: "steer" as const }
  const metadata = {
    ordinaryTaskProgress: true,
    origin: {
      kind: "agent-message",
      taskID: task.taskID,
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      toolCallID: input.toolCallID,
    },
  }
  const source = yield* db
    .select({
      seq: SessionMessageTable.seq,
      agent: sql<string>`json_extract(${SessionMessageTable.data}, '$.agent')`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, input.assistantMessageID),
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`exists (select 1 from json_each(${SessionMessageTable.data}, '$.content') as part
      where json_extract(part.value, '$.type') = 'tool'
        and json_extract(part.value, '$.name') = 'SendMessage'
        and json_extract(part.value, '$.id') = ${input.toolCallID})`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const initial = yield* SessionInput.find(db, task.inputID)
  if (
    !source ||
    source.agent !== input.agent ||
    initial?.promotedSeq === undefined ||
    source.seq <= initial.promotedSeq
  )
    return yield* new SessionAgentTask.Conflict({
      reason: "Parent message source does not belong to this Task's child execution",
    })

  const validate = (requireOwner = false) =>
    Effect.gen(function* () {
      const child = yield* db
        .select({ parentID: SessionTable.parent_id, agent: SessionTable.agent })
        .from(SessionTable)
        .where(eq(SessionTable.id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      const parent = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.id, input.parentID))
        .get()
        .pipe(Effect.orDie)
      const current = yield* SessionAgentTask.latest(db, input.sessionID)
      if (
        !child ||
        !parent ||
        child.parentID !== input.parentID ||
        (child.agent !== null && child.agent !== input.agent) ||
        current?.taskID !== task.taskID
      )
        return yield* new SessionAgentTask.Conflict({ reason: "Parent message ownership changed" })
      const saved = yield* SessionInput.find(db, id)
      if (saved) {
        if (!SessionInput.equivalent(saved, expected))
          return yield* new SessionAgentTask.Conflict({
            reason: "Parent message source was already used for different content",
          })
        if (!requireOwner) return saved
      }
      const owner = yield* jobs.get(task.taskID)
      if (
        current.state !== "running" ||
        owner?.status !== "running" ||
        owner.settlement ||
        owner.type !== "task" ||
        owner.metadata?.ordinaryTask !== true ||
        owner.metadata?.sessionId !== input.sessionID ||
        owner.metadata?.parentSessionId !== input.parentID ||
        owner.metadata?.agent !== input.agent
      )
        return yield* new SessionAgentTask.Conflict({
          reason: "No live execution owner for this ordinary Task; parent messaging does not resume old work",
        })
    })
  if (!(yield* validate())) {
    yield* events
      .publish(
        SessionEvent.PromptAdmitted,
        {
          sessionID: input.parentID,
          messageID: id,
          timestamp: yield* DateTime.now,
          prompt,
          delivery: "steer",
          metadata,
        },
        {
          metadata,
          // The projector has already inserted our input in this transaction;
          // that row must not bypass the live-owner check for a fresh admission.
          commit: () => validate(true).pipe(Effect.asVoid, Effect.orDie),
        },
      )
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof SessionAgentTask.Conflict
            ? Effect.fail(defect)
            : defect instanceof SessionInput.LifecycleConflict
              ? validate().pipe(Effect.flatMap((saved) => (saved ? Effect.void : Effect.die(defect))))
              : Effect.die(defect),
        ),
      )
  }
  return {
    success: true,
    message: "Progress message saved to your parent's inbox",
    target: input.parentID,
    taskID: task.taskID,
    inputID: id,
    agentId: input.sessionID,
  }
})
