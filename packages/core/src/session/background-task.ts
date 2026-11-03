export * as SessionBackgroundTask from "./background-task"

import { and, desc, eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { BackgroundJob } from "../background-job"
import type { Database } from "../database/database"
import { EventTable } from "../event/sql"
import { SessionEvent } from "./event"
import type { SessionSchema } from "./schema"

const Started = Schema.Struct({
  assistantMessageID: Schema.String,
  callID: Schema.String,
  structured: Schema.Struct({ task_id: Schema.String, outputFile: Schema.String.pipe(Schema.optional) }),
})
const Called = Schema.Struct({
  tool: Schema.Literals(["bash", "Bash", "Monitor"]),
  input: Schema.Struct({ command: Schema.String, description: Schema.String.pipe(Schema.optional) }),
  provider: Schema.Struct({ executed: Schema.Literal(false) }),
})
const Outcome = Schema.Struct({
  taskID: Schema.String,
  toolCallID: Schema.String,
  status: Schema.Literals(["completed", "error", "cancelled"]),
  exitCode: Schema.Number.pipe(Schema.optional),
  output: Schema.String.pipe(Schema.optional),
  error: Schema.String.pipe(Schema.optional),
})
const Completion = Schema.Struct({
  metadata: Schema.Struct({
    origin: Schema.Struct({ kind: Schema.Literal("task-notification") }),
    backgroundTask: Outcome,
  }),
})

/** Persist observation only. A saved record never restores a process or grants cancellation authority. */
export function provenance(info: BackgroundJob.Info, toolCallID: string) {
  return {
    origin: { kind: "task-notification" },
    taskNotification: true,
    backgroundTask: {
      taskID: info.id,
      toolCallID,
      status: info.status,
      ...(info.exitCode === undefined ? {} : { exitCode: info.exitCode }),
      ...(info.output === undefined ? {} : { output: info.output }),
      ...(info.error === undefined ? {} : { error: info.error }),
    },
  }
}

export const get = Effect.fn("SessionBackgroundTask.get")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  taskID: string,
) {
  if (!taskID.startsWith("job_")) return
  // Read the durable tool receipt, not compacted model history or arbitrary notification text.
  const receipt = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, sessionID),
        eq(EventTable.type, `${SessionEvent.Tool.Success.type}.${SessionEvent.Tool.Success.durable?.version}`),
        sql`json_extract(${EventTable.data}, '$.structured.task_id') = ${taskID}`,
      ),
    )
    .orderBy(desc(EventTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!Schema.is(Started)(receipt?.data)) return
  const start = receipt.data
  const call = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, sessionID),
        eq(EventTable.type, `${SessionEvent.Tool.Called.type}.${SessionEvent.Tool.Called.durable?.version}`),
        sql`json_extract(${EventTable.data}, '$.assistantMessageID') = ${start.assistantMessageID}`,
        sql`json_extract(${EventTable.data}, '$.callID') = ${start.callID}`,
      ),
    )
    .orderBy(desc(EventTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!Schema.is(Called)(call?.data)) return
  const completion = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, sessionID),
        eq(EventTable.type, `${SessionEvent.PromptAdmitted.type}.${SessionEvent.PromptAdmitted.durable?.version}`),
        sql`json_extract(${EventTable.data}, '$.messageID') = ${`msg_task_notification_${taskID}`}`,
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const outcome =
    Schema.is(Completion)(completion?.data) &&
    completion.data.metadata.backgroundTask.taskID === taskID &&
    completion.data.metadata.backgroundTask.toolCallID === start.callID
      ? completion.data.metadata.backgroundTask
      : undefined
  return {
    taskID,
    description: call.data.input.description ?? call.data.input.command,
    outputFile: start.structured.outputFile,
    outcome,
  }
})
