export * as SessionAgentTask from "./agent-task"

import { and, desc, eq, isNull, ne, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { Source, Task, Receipt, Outcome, Notification } from "@opencode-ai/schema/session-agent-task"
import type { Database } from "../database/database"
import { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { Prompt } from "./prompt"
import {
  SessionAgentTaskTable,
  SessionAgentTaskInputTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
} from "./sql"

export { Source, Task, Receipt, Outcome, Notification }
type DB = Database.Interface["db"]

/** Runs inside the event transaction; only indexed DB reads and in-memory authorization state are allowed. */
export type Guard = { readonly snapshot: string; readonly current: () => string | Effect.Effect<string> }
export type SourceInput = {
  readonly source: Source
  readonly prompt: Prompt
  readonly delivery: SessionInput.Delivery
  readonly inputID?: SessionMessage.ID
}
export type Reservation = SourceInput & {
  readonly childID?: SessionSchema.ID
  readonly taskID?: string
  readonly name: string
  readonly description: string
  readonly agent: string
  readonly parentAgent?: string
  readonly query: Task["query"]
  readonly guard: Guard
}
export type Admission = SourceInput & { readonly taskID: string; readonly guard: Guard }
export type Acknowledgement = { readonly task: Task; readonly receipt: Receipt; readonly replayed: boolean }

export class Conflict extends Schema.TaggedErrorClass<Conflict>()("SessionAgentTask.Conflict", {
  reason: Schema.String,
}) {
  override get message() {
    return `Agent task request rejected: ${this.reason}`
  }
}

export const get = Effect.fn("SessionAgentTask.get")(function* (db: DB, taskID: string) {
  return (yield* db
    .select()
    .from(SessionAgentTaskTable)
    .where(eq(SessionAgentTaskTable.task_id, taskID))
    .get()
    .pipe(Effect.orDie))?.data
})

export const active = Effect.fn("SessionAgentTask.active")(function* (db: DB, childID: SessionSchema.ID) {
  return (yield* db
    .select()
    .from(SessionAgentTaskTable)
    .where(and(eq(SessionAgentTaskTable.child_id, childID), ne(SessionAgentTaskTable.state, "settled")))
    .get()
    .pipe(Effect.orDie))?.data
})

export const latest = Effect.fn("SessionAgentTask.latest")(function* (db: DB, childID: SessionSchema.ID) {
  return (yield* db
    .select()
    .from(SessionAgentTaskTable)
    .where(eq(SessionAgentTaskTable.child_id, childID))
    .orderBy(desc(sql`rowid`))
    .limit(1)
    .get()
    .pipe(Effect.orDie))?.data
})

export const findSource = Effect.fn("SessionAgentTask.findSource")(function* (db: DB, source: Source) {
  return (yield* db
    .select()
    .from(SessionAgentTaskInputTable)
    .where(
      and(
        eq(SessionAgentTaskInputTable.parent_session_id, source.parentSessionID),
        eq(SessionAgentTaskInputTable.assistant_message_id, source.assistantMessageID),
        eq(SessionAgentTaskInputTable.tool_call_id, source.toolCallID),
      ),
    )
    .get()
    .pipe(Effect.orDie))?.data
})

export const inputs = Effect.fn("SessionAgentTask.inputs")(function* (db: DB, taskID: string) {
  return (yield* db
    .select()
    .from(SessionAgentTaskInputTable)
    .where(eq(SessionAgentTaskInputTable.task_id, taskID))
    .all()
    .pipe(Effect.orDie)).map((row) => row.data)
})

export const reserve = Effect.fn("SessionAgentTask.reserve")(function* (
  db: DB,
  events: EventV2.Interface,
  input: Reservation,
) {
  const stored = yield* findSource(db, input.source)
  if (stored) return yield* acknowledge(db, stored, input, true, input)
  const timestamp = yield* DateTime.now
  const childID = input.childID ?? SessionSchema.ID.create()
  const taskID = input.taskID ?? `task_${SessionMessage.ID.create()}`
  const inputID = input.inputID ?? SessionMessage.ID.create()
  const task: Task = {
    taskID,
    childID,
    inputID,
    source: input.source,
    authorization: input.guard.snapshot,
    name: input.name,
    description: input.description,
    agent: input.agent,
    parentAgent: input.parentAgent,
    query: input.query,
    state: "preparing",
    timeCreated: DateTime.toEpochMillis(timestamp),
    timeUpdated: DateTime.toEpochMillis(timestamp),
  }
  const receipt: Receipt = {
    taskID,
    childID,
    inputID,
    source: input.source,
    prompt: input.prompt,
    delivery: input.delivery,
  }
  return yield* events
    .publish(
      SessionEvent.AgentTask.Reserved,
      { sessionID: childID, timestamp, task, receipt },
      {
        commit: () => checkGuard(input.guard),
      },
    )
    .pipe(
      Effect.flatMap(() => acknowledge(db, receipt, input, false, input)),
      reconcile(db, input, false, input),
    )
})

export const admit = Effect.fn("SessionAgentTask.admit")(function* (
  db: DB,
  events: EventV2.Interface,
  input: Admission,
) {
  const task = yield* requireTask(db, input.taskID)
  const stored = yield* findSource(db, input.source)
  if (stored) {
    yield* acknowledge(db, stored, input, true)
    if (yield* SessionInput.find(db, stored.inputID)) return yield* acknowledge(db, stored, input, true)
    if (task.state !== "preparing") return yield* acknowledge(db, stored, input, true)
  }
  const receipt: Receipt = stored ?? {
    taskID: task.taskID,
    childID: task.childID,
    inputID: input.inputID ?? SessionMessage.ID.create(),
    source: input.source,
    prompt: input.prompt,
    delivery: input.delivery,
  }
  const timestamp = yield* DateTime.now
  return yield* events
    .publish(
      SessionEvent.PromptAdmitted,
      {
        sessionID: task.childID,
        messageID: receipt.inputID,
        timestamp,
        prompt: input.prompt,
        delivery: input.delivery,
        agentTask: receipt,
      },
      {
        commit: () => checkGuard(input.guard, task.authorization),
      },
    )
    .pipe(
      Effect.flatMap(() => acknowledge(db, receipt, input, false)),
      reconcile(db, input, true),
    )
})

export const claim = Effect.fn("SessionAgentTask.claim")(function* (
  db: DB,
  events: EventV2.Interface,
  input: { readonly taskID: string; readonly outcome: Outcome },
) {
  const task = yield* requireTask(db, input.taskID)
  if (task.state === "closing" || task.state === "settled") return { task, claimed: false }
  return yield* events
    .publish(SessionEvent.AgentTask.Claimed, {
      sessionID: task.childID,
      timestamp: yield* DateTime.now,
      taskID: task.taskID,
      outcome: input.outcome,
    })
    .pipe(
      Effect.flatMap(() => requireTask(db, task.taskID)),
      Effect.map((task) => ({ task, claimed: true })),
      Effect.catchDefect((error) =>
        error instanceof Conflict && ["pending-input", "unprocessed-input", "sealed"].includes(error.reason)
          ? requireTask(db, task.taskID).pipe(Effect.map((task) => ({ task, claimed: false })))
          : error instanceof Conflict
            ? Effect.fail(error)
            : Effect.die(error),
      ),
    )
})

/** Call only after the winning task's execution and observers have been cleaned up. */
export const settle = Effect.fn("SessionAgentTask.settle")(function* (
  db: DB,
  events: EventV2.Interface,
  input: { readonly taskID: string; readonly notification?: Notification },
) {
  const task = yield* requireTask(db, input.taskID)
  if (task.state === "settled") {
    if (!isDeepStrictEqual(task.notification, input.notification))
      return yield* Effect.fail(new Conflict({ reason: "notification-conflict" }))
    return task
  }
  return yield* events
    .publish(
      SessionEvent.AgentTask.Settled,
      {
        // Admission must use the parent's sequence for steer ordering and safe-boundary cutoffs.
        sessionID: input.notification?.parentSessionID ?? task.childID,
        timestamp: yield* DateTime.now,
        taskID: task.taskID,
        ...(input.notification ? { childID: task.childID, notification: input.notification } : {}),
      },
      { id: EventV2.ID.make(`evt_task_settlement_${task.taskID}`), metadata: input.notification?.metadata },
    )
    .pipe(
      Effect.flatMap(() => requireTask(db, task.taskID)),
      Effect.catchDefect((error) =>
        Effect.gen(function* () {
          const stored = yield* requireTask(db, task.taskID)
          if (stored.state === "settled") {
            if (!isDeepStrictEqual(stored.notification, input.notification))
              return yield* Effect.fail(new Conflict({ reason: "notification-conflict" }))
            return stored
          }
          return yield* error instanceof Conflict ? Effect.fail(error) : Effect.die(error)
        }),
      ),
    )
})

export const recordDeliveryError = Effect.fn("SessionAgentTask.recordDeliveryError")(function* (
  db: DB,
  events: EventV2.Interface,
  input: { readonly taskID: string; readonly error: string },
) {
  const task = yield* requireTask(db, input.taskID)
  return yield* events
    .publish(SessionEvent.AgentTask.DeliveryFailed, {
      sessionID: task.childID,
      timestamp: yield* DateTime.now,
      taskID: task.taskID,
      error: input.error,
    })
    .pipe(
      Effect.flatMap(() => requireTask(db, task.taskID)),
      classify,
    )
})

export const projectReserved = Effect.fn("SessionAgentTask.projectReserved")(function* (
  db: DB,
  task: Task,
  receipt: Receipt,
  childID: SessionSchema.ID,
) {
  if (
    task.childID !== childID ||
    task.state !== "preparing" ||
    task.outcome ||
    task.taskID !== receipt.taskID ||
    task.childID !== receipt.childID ||
    task.inputID !== receipt.inputID ||
    JSON.stringify(task.source) !== JSON.stringify(receipt.source)
  )
    return yield* Effect.die(new Conflict({ reason: "reservation-provenance" }))
  if (yield* findSource(db, receipt.source)) return yield* Effect.die(new Conflict({ reason: "source-exists" }))
  if (yield* active(db, task.childID)) return yield* Effect.die(new Conflict({ reason: "child-active" }))
  const parent = yield* db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, task.source.parentSessionID))
    .get()
    .pipe(Effect.orDie)
  if (!parent) return yield* Effect.die(new Conflict({ reason: "parent-missing" }))
  const child = yield* db.select().from(SessionTable).where(eq(SessionTable.id, task.childID)).get().pipe(Effect.orDie)
  if (child && (child.parent_id !== task.source.parentSessionID || !(yield* latest(db, task.childID))))
    return yield* Effect.die(new Conflict({ reason: "child-provenance" }))
  yield* validateSource(db, receipt.source)
  yield* db
    .insert(SessionAgentTaskTable)
    .values({
      task_id: task.taskID,
      child_id: task.childID,
      parent_session_id: task.source.parentSessionID,
      state: task.state,
      data: task,
    })
    .run()
    .pipe(Effect.orDie)
  yield* insertReceipt(db, receipt)
})

export const projectAdmitted = Effect.fn("SessionAgentTask.projectAdmitted")(function* (
  db: DB,
  receipt: Receipt,
  timestamp: DateTime.Utc,
) {
  const task = yield* requireTask(db, receipt.taskID).pipe(Effect.orDie)
  if (!["preparing", "running"].includes(task.state)) return yield* Effect.die(new Conflict({ reason: "sealed" }))
  if (task.childID !== receipt.childID || task.source.parentSessionID !== receipt.source.parentSessionID)
    return yield* Effect.die(new Conflict({ reason: "child-provenance" }))
  const child = yield* db.select().from(SessionTable).where(eq(SessionTable.id, task.childID)).get().pipe(Effect.orDie)
  if (child?.parent_id !== task.source.parentSessionID)
    return yield* Effect.die(new Conflict({ reason: "child-provenance" }))
  const stored = yield* findSource(db, receipt.source)
  if (stored && !sameReceipt(stored, receipt)) return yield* Effect.die(new Conflict({ reason: "source-conflict" }))
  if (task.state === "preparing" && receipt.inputID !== task.inputID)
    return yield* Effect.die(new Conflict({ reason: "preparing" }))
  if (task.state === "running" && receipt.delivery !== "steer")
    return yield* Effect.die(new Conflict({ reason: "active-requires-steer" }))
  yield* validateSource(db, receipt.source)
  if (!stored) yield* insertReceipt(db, receipt)
  yield* storeTask(db, { ...task, state: "running", timeUpdated: DateTime.toEpochMillis(timestamp) })
})

export const projectClaimed = Effect.fn("SessionAgentTask.projectClaimed")(function* (
  db: DB,
  taskID: string,
  outcome: Outcome,
  seq: number,
  timestamp: DateTime.Utc,
  childID: SessionSchema.ID,
) {
  const task = yield* requireTask(db, taskID, childID).pipe(Effect.orDie)
  if (!["preparing", "running"].includes(task.state)) return yield* Effect.die(new Conflict({ reason: "sealed" }))
  const pending = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.agent_task_id, taskID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.cancelled_seq),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  if (outcome.status === "completed") {
    if (pending.length) return yield* Effect.die(new Conflict({ reason: "pending-input" }))
    if (task.state !== "running" || !outcome.resultMessageID || !outcome.text?.trim())
      return yield* Effect.die(new Conflict({ reason: "missing-final-result" }))
    const result = yield* db
      .select()
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.id, outcome.resultMessageID), eq(SessionMessageTable.session_id, task.childID)))
      .get()
      .pipe(Effect.orDie)
    const first = yield* SessionInput.find(db, task.inputID)
    if (!result || result.type !== "assistant" || !first || result.seq <= first.admittedSeq)
      return yield* Effect.die(new Conflict({ reason: "result-provenance" }))
    const message = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      ...result.data,
      id: result.id,
      type: result.type,
    })
    if (
      message.finish !== "stop" ||
      message.error ||
      message.time.completed === undefined ||
      message.content.some((part) => part.type === "tool") ||
      message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n") !== outcome.text
    )
      return yield* Effect.die(new Conflict({ reason: "not-final-result" }))
    const accepted = yield* inputs(db, taskID)
    if (!outcome.inputIDs || outcome.inputIDs.some((id) => !accepted.some((receipt) => receipt.inputID === id)))
      return yield* Effect.die(new Conflict({ reason: "input-range" }))
    if (accepted.some((receipt) => !outcome.inputIDs?.includes(receipt.inputID)))
      return yield* Effect.die(new Conflict({ reason: "unprocessed-input" }))
  }
  yield* storeTask(db, { ...task, state: "closing", outcome, timeUpdated: DateTime.toEpochMillis(timestamp) })
  if (outcome.status !== "completed")
    yield* db
      .update(SessionInputTable)
      .set({ cancelled_seq: seq })
      .where(
        and(
          eq(SessionInputTable.agent_task_id, taskID),
          isNull(SessionInputTable.promoted_seq),
          isNull(SessionInputTable.cancelled_seq),
        ),
      )
      .run()
      .pipe(Effect.orDie)
})

export const projectSettled = Effect.fn("SessionAgentTask.projectSettled")(function* (
  db: DB,
  taskID: string,
  timestamp: DateTime.Utc,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly childID?: SessionSchema.ID
    readonly notification?: Notification
    readonly seq: number
  },
) {
  const task = yield* requireTask(db, taskID, input.childID ?? input.sessionID).pipe(Effect.orDie)
  if (
    input.notification &&
    (input.childID !== task.childID ||
      input.notification.parentSessionID !== input.sessionID ||
      input.sessionID !== task.source.parentSessionID ||
      input.notification.id !== `msg_task_notification_${taskID}`)
  )
    return yield* Effect.die(new Conflict({ reason: "notification-provenance" }))
  if (!input.notification && (input.childID !== undefined || input.sessionID !== task.childID))
    return yield* Effect.die(new Conflict({ reason: "notification-provenance" }))
  if (task.state === "settled" && !isDeepStrictEqual(task.notification, input.notification))
    return yield* Effect.die(new Conflict({ reason: "notification-conflict" }))
  if (task.state !== "settled") {
    if (task.state !== "closing" || !task.outcome) return yield* Effect.die(new Conflict({ reason: "not-claimed" }))
    yield* storeTask(db, {
      ...task,
      state: "settled",
      deliveryError: undefined,
      notification: input.notification,
      timeUpdated: DateTime.toEpochMillis(timestamp),
    })
  }
  // Rebuilding only the parent projection retains the child's ledger and restores this same notification.
  if (task.state === "settled" && input.notification) {
    const stored = yield* SessionInput.find(db, input.notification.id)
    if (stored) {
      if (
        stored.sessionID !== input.notification.parentSessionID ||
        stored.delivery !== "steer" ||
        stored.admittedSeq !== input.seq ||
        !isDeepStrictEqual(stored.prompt, input.notification.prompt)
      )
        return yield* Effect.die(new Conflict({ reason: "notification-conflict" }))
      return
    }
  }
  if (input.notification)
    yield* SessionInput.projectAdmitted(db, {
      id: input.notification.id,
      sessionID: input.notification.parentSessionID,
      prompt: input.notification.prompt,
      delivery: "steer",
      admittedSeq: input.seq,
      timeCreated: timestamp,
    })
})

export const projectDeliveryError = Effect.fn("SessionAgentTask.projectDeliveryError")(function* (
  db: DB,
  taskID: string,
  error: string,
  timestamp: DateTime.Utc,
  childID: SessionSchema.ID,
) {
  const task = yield* requireTask(db, taskID, childID).pipe(Effect.orDie)
  if (task.state !== "closing") return yield* Effect.die(new Conflict({ reason: "not-claimed" }))
  yield* storeTask(db, { ...task, deliveryError: error, timeUpdated: DateTime.toEpochMillis(timestamp) })
})

function checkGuard(guard: Guard, authorization = guard.snapshot) {
  return Effect.gen(function* () {
    const value = guard.current()
    const current = typeof value === "string" ? value : yield* value
    if (current !== guard.snapshot || authorization !== guard.snapshot)
      return yield* Effect.die(new Conflict({ reason: "authorization-changed" }))
  })
}

const requireTask = Effect.fn("SessionAgentTask.requireTask")(function* (
  db: DB,
  taskID: string,
  childID?: SessionSchema.ID,
) {
  const task = yield* get(db, taskID)
  if (task && childID !== undefined && task.childID !== childID)
    return yield* Effect.fail(new Conflict({ reason: "child-provenance" }))
  return task ?? (yield* Effect.fail(new Conflict({ reason: "task-missing" })))
})

const acknowledge = Effect.fn("SessionAgentTask.acknowledge")(function* (
  db: DB,
  receipt: Receipt,
  input: SourceInput & { readonly childID?: SessionSchema.ID; readonly taskID?: string },
  replayed: boolean,
  reservation?: Reservation,
) {
  if (
    (input.childID !== undefined && input.childID !== receipt.childID) ||
    (input.taskID !== undefined && input.taskID !== receipt.taskID) ||
    (input.inputID !== undefined && input.inputID !== receipt.inputID) ||
    receipt.delivery !== input.delivery ||
    JSON.stringify(Schema.encodeSync(Prompt)(receipt.prompt)) !==
      JSON.stringify(Schema.encodeSync(Prompt)(input.prompt))
  )
    return yield* Effect.fail(new Conflict({ reason: "source-conflict" }))
  const task = yield* requireTask(db, receipt.taskID)
  // A later steer has its own source and description; it cannot change the task's saved execution policy.
  if (
    reservation &&
    receipt.inputID === task.inputID &&
    (task.agent !== reservation.agent ||
      task.name !== reservation.name ||
      task.description !== reservation.description ||
      task.parentAgent !== reservation.parentAgent ||
      (task.query.contextMode ?? "fork") !== (reservation.query.contextMode ?? "fork") ||
      task.query.maxTurns !== reservation.query.maxTurns ||
      task.query.maxOutputTokens !== reservation.query.maxOutputTokens ||
      task.query.model?.id !== reservation.query.model?.id ||
      task.query.model?.providerID !== reservation.query.model?.providerID)
  )
    return yield* Effect.fail(new Conflict({ reason: "source-conflict" }))
  return { task, receipt, replayed }
})

function reconcile(
  db: DB,
  input: SourceInput & { readonly childID?: SessionSchema.ID; readonly taskID?: string },
  admitted = false,
  reservation?: Reservation,
) {
  return Effect.catchDefect((error: unknown) =>
    Effect.gen(function* () {
      const receipt = yield* findSource(db, input.source)
      if (receipt && (!admitted || (yield* SessionInput.find(db, receipt.inputID))))
        return yield* acknowledge(db, receipt, input, true, reservation)
      return yield* error instanceof Conflict ? Effect.fail(error) : Effect.die(error)
    }),
  )
}

const classify = Effect.catchDefect((error: unknown) =>
  error instanceof Conflict ? Effect.fail(error) : Effect.die(error),
)

function sameReceipt(a: Receipt, b: Receipt) {
  return (
    a.inputID === b.inputID &&
    a.taskID === b.taskID &&
    a.childID === b.childID &&
    JSON.stringify(Schema.encodeSync(Prompt)(a.prompt)) === JSON.stringify(Schema.encodeSync(Prompt)(b.prompt)) &&
    a.delivery === b.delivery
  )
}

const validateSource = Effect.fn("SessionAgentTask.validateSource")(function* (db: DB, source: Source) {
  const message = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, source.assistantMessageID),
        eq(SessionMessageTable.session_id, source.parentSessionID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!message || message.type !== "assistant") return yield* Effect.die(new Conflict({ reason: "source-provenance" }))
})

const insertReceipt = (db: DB, receipt: Receipt) =>
  db
    .insert(SessionAgentTaskInputTable)
    .values({
      input_id: receipt.inputID,
      task_id: receipt.taskID,
      parent_session_id: receipt.source.parentSessionID,
      assistant_message_id: receipt.source.assistantMessageID,
      tool_call_id: receipt.source.toolCallID,
      data: receipt,
    })
    .run()
    .pipe(Effect.orDie)
const storeTask = (db: DB, task: Task) =>
  db
    .update(SessionAgentTaskTable)
    .set({ state: task.state, data: task })
    .where(eq(SessionAgentTaskTable.task_id, task.taskID))
    .run()
    .pipe(Effect.orDie)
