export * as SessionAgentTask from "./agent-task"

import { and, desc, eq, isNull, ne, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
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

export const members = Effect.fn("SessionAgentTask.members")(function* (db: DB, rootID: SessionSchema.ID) {
  const rows = yield* db
    .select({ task: SessionAgentTaskTable.data })
    .from(SessionAgentTaskTable)
    .where(
      sql`${SessionAgentTaskTable.parent_session_id} in (
      with recursive ordinary(id) as (
        select ${SessionTable.id} from ${SessionTable} where ${SessionTable.id} = ${rootID}
        union
        select child.id from session child join ordinary on child.parent_id = ordinary.id
        where json_type(child.metadata, '$.staticWorkflow') is null
          and json_type(child.metadata, '$.dynamicWorkflow') is null
          and exists (select 1 from session_agent_task task where task.child_id = child.id and task.parent_session_id = child.parent_id)
      ) select id from ordinary
    ) and not exists (select 1 from session child where child.id = ${SessionAgentTaskTable.child_id}
      and (json_type(child.metadata, '$.staticWorkflow') is not null or json_type(child.metadata, '$.dynamicWorkflow') is not null))`,
    )
    .orderBy(desc(sql`rowid`))
    .all()
    .pipe(Effect.orDie)
  const latest = new Map<SessionSchema.ID, Task>()
  for (const row of rows) if (!latest.has(row.task.childID)) latest.set(row.task.childID, row.task)
  return Array.from(latest.values())
})

export const findSource = Effect.fn("SessionAgentTask.findSource")(function* (db: DB, source: Source) {
  return (yield* db
    .select()
    .from(SessionAgentTaskInputTable)
    .where(
      and(
        source.senderSessionID === undefined
          ? eq(SessionAgentTaskInputTable.parent_session_id, source.parentSessionID)
          : undefined,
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
  const sender = input.source.senderSessionID
  const receiver = sender ?? (input.query.interactive === true ? input.source.parentSessionID : undefined)
  const reportTo = input.query.interactive !== false && receiver && !(yield* isAncestor(db, childID, receiver))
    ? { sessionID: receiver, taskID: (yield* active(db, receiver))?.taskID }
    : undefined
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
    ...(reportTo ? { reportTo } : {}),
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
  input: { readonly taskID: string; readonly notification?: Notification; readonly worktree?: Outcome["worktree"] },
) {
  while (true) {
    const task = yield* requireTask(db, input.taskID)
    const notification = input.notification && task.query.interactive === false
      ? { ...input.notification, parentSessionID: yield* notificationReceiver(db, task, input.notification) }
      : input.notification
    if (task.state === "settled" && (!notification || task.notification)) {
      if (input.worktree && !isDeepStrictEqual(task.outcome?.worktree, input.worktree))
        return yield* Effect.fail(new Conflict({ reason: "worktree-conflict" }))
      if (notification && !isDeepStrictEqual(task.notification, notification))
        return yield* Effect.fail(new Conflict({ reason: "notification-conflict" }))
      return task
    }
    const settled = yield* events
      .publish(
        SessionEvent.AgentTask.Settled,
        {
          // Admission must use the receiver's sequence for steer ordering and safe-boundary cutoffs.
          sessionID: notification?.parentSessionID ?? task.childID,
          timestamp: yield* DateTime.now,
          taskID: task.taskID,
          ...(input.worktree ? { worktree: input.worktree } : {}),
          ...(notification ? { childID: task.childID, notification } : {}),
        },
        {
          id: EventV2.ID.make(`evt_task_${notification ? "settlement" : "completion"}_${task.taskID}`),
          metadata: notification?.metadata,
          ...(notification && task.query.interactive === false ? { commit: () => Effect.gen(function* () {
            // The launcher may finish after routing but before admission. Roll back
            // and choose again so the event and prompt keep the same aggregate.
            if ((yield* notificationReceiver(db, task, notification).pipe(Effect.orDie)) !== notification.parentSessionID)
              return yield* Effect.die(new Conflict({ reason: "notification-receiver-changed" }))
          }) } : {}),
        },
      )
      .pipe(
        Effect.flatMap(() => requireTask(db, task.taskID)),
        Effect.catchDefect((error) =>
          Effect.gen(function* () {
            if (error instanceof Conflict && error.reason === "notification-receiver-changed") return
            const stored = yield* requireTask(db, task.taskID)
            if (stored.state === "settled" && (!notification || stored.notification)) {
              if (notification && !isDeepStrictEqual(stored.notification, notification))
                return yield* Effect.fail(new Conflict({ reason: "notification-conflict" }))
              return stored
            }
            return yield* error instanceof Conflict ? Effect.fail(error) : Effect.die(error)
          }),
        ),
      )
    if (settled) return settled
  }
})

const notificationReceiver = Effect.fn("SessionAgentTask.notificationReceiver")(function* (db: DB, task: Task, notification: Notification) {
  const rootID = yield* ordinaryRoot(db, task.source.parentSessionID)
  if (notification.parentSessionID !== task.source.parentSessionID && notification.parentSessionID !== rootID)
    return yield* new Conflict({ reason: "notification-provenance" })
  if (task.notification) return task.notification.parentSessionID
  const parent = yield* latest(db, task.source.parentSessionID)
  return parent && parent.state !== "running" ? rootID : task.source.parentSessionID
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
  if (task.reportTo && (task.reportTo.sessionID !== (task.source.senderSessionID ?? task.source.parentSessionID) ||
      (yield* isAncestor(db, task.childID, task.reportTo.sessionID)) ||
      (task.reportTo.taskID && (yield* get(db, task.reportTo.taskID))?.childID !== task.reportTo.sessionID)))
    return yield* Effect.die(new Conflict({ reason: "reporting-provenance" }))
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
  if (task.query.name !== undefined) {
    if (!task.query.name.trim() || task.query.name === "main")
      return yield* Effect.die(new Conflict({ reason: "Agent name must be nonempty and cannot be main" }))
    const rootID = yield* ordinaryRoot(db, task.source.parentSessionID).pipe(Effect.orDie)
    const registered = yield* members(db, rootID)
    if (registered.some((other) => other.childID !== task.childID && other.query.name === task.query.name))
      return yield* Effect.die(
        new Conflict({ reason: `Agent name '${task.query.name}' is already registered in this conversation` }),
      )
  }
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
    if (yield* SessionInput.hasPending(db, task.childID, "steer"))
      return yield* Effect.die(new Conflict({ reason: "pending-input" }))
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
    readonly worktree?: Outcome["worktree"]
    readonly seq: number
  },
) {
  const task = yield* requireTask(db, taskID, input.childID ?? input.sessionID).pipe(Effect.orDie)
  if (
    input.worktree &&
    (task.query.isolation !== "worktree" ||
      (task.outcome?.worktree && !isDeepStrictEqual(task.outcome.worktree, input.worktree)))
  )
    return yield* Effect.die(new Conflict({ reason: "worktree-conflict" }))
  if (
    input.notification &&
    (input.childID !== task.childID ||
      input.notification.parentSessionID !== input.sessionID ||
      (input.sessionID !== (task.reportTo?.sessionID ?? task.source.parentSessionID) &&
        !(task.query.interactive === false && input.sessionID === (yield* ordinaryRoot(db, task.source.parentSessionID).pipe(Effect.orDie)))) ||
      input.notification.id !== `msg_task_notification_${taskID}`)
  )
    return yield* Effect.die(new Conflict({ reason: "notification-provenance" }))
  if (!input.notification && (input.childID !== undefined || input.sessionID !== task.childID))
    return yield* Effect.die(new Conflict({ reason: "notification-provenance" }))
  if (
    task.state === "settled" &&
    task.notification &&
    input.notification &&
    !isDeepStrictEqual(task.notification, input.notification)
  )
    return yield* Effect.die(new Conflict({ reason: "notification-conflict" }))
  if (task.state !== "settled" || (!task.notification && input.notification)) {
    if (!["closing", "settled"].includes(task.state) || !task.outcome)
      return yield* Effect.die(new Conflict({ reason: "not-claimed" }))
    yield* storeTask(db, {
      ...task,
      state: "settled",
      deliveryError: undefined,
      notification: input.notification,
      outcome: input.worktree ? { ...task.outcome, worktree: input.worktree } : task.outcome,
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
  if (!["closing", "settled"].includes(task.state) || !task.outcome)
    return yield* Effect.die(new Conflict({ reason: "not-claimed" }))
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
    !sameSource(receipt.source, input.source) ||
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
      task.query.name !== reservation.query.name ||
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
    sameSource(a.source, b.source) &&
    a.inputID === b.inputID &&
    a.taskID === b.taskID &&
    a.childID === b.childID &&
    JSON.stringify(Schema.encodeSync(Prompt)(a.prompt)) === JSON.stringify(Schema.encodeSync(Prompt)(b.prompt)) &&
    a.delivery === b.delivery
  )
}

export function messageInputID(
  source: Pick<Source, "assistantMessageID" | "toolCallID"> & { readonly sessionID: SessionSchema.ID },
) {
  return SessionMessage.ID.make(
    `msg_agent_progress_${createHash("sha256")
      .update(JSON.stringify([source.sessionID, source.assistantMessageID, source.toolCallID]))
      .digest("hex")}`,
  )
}

function sameSource(a: Source, b: Source) {
  return (
    a.parentSessionID === b.parentSessionID &&
    (a.senderSessionID ?? a.parentSessionID) === (b.senderSessionID ?? b.parentSessionID) &&
    a.assistantMessageID === b.assistantMessageID &&
    a.toolCallID === b.toolCallID
  )
}

export const pendingReports = Effect.fn("SessionAgentTask.pendingReports")(function* (db: DB, taskID: string) {
  return (yield* db.select({ task: SessionAgentTaskTable.data }).from(SessionAgentTaskTable)
    .where(sql`json_extract(${SessionAgentTaskTable.data}, '$.reportTo.taskID') = ${taskID}
      and json_type(${SessionAgentTaskTable.data}, '$.notification') is null`)
    .all().pipe(Effect.orDie)).map((row) => row.task)
})

const isAncestor = Effect.fn("SessionAgentTask.isAncestor")(function* (db: DB, ancestor: SessionSchema.ID, child: SessionSchema.ID) {
  const visited = new Set<SessionSchema.ID>()
  let current: SessionSchema.ID | null = child
  while (current && !visited.has(current)) {
    if (current === ancestor) return true
    visited.add(current)
    current = (yield* db.select({ parentID: SessionTable.parent_id }).from(SessionTable)
      .where(eq(SessionTable.id, current)).get().pipe(Effect.orDie))?.parentID ?? null
  }
  return false
})

/** A conversation contains only ordinary Task edges, never internal or Workflow forks. */
export const ordinaryRoot = Effect.fn("SessionAgentTask.ordinaryRoot")(function* (db: DB, sessionID: SessionSchema.ID) {
  return (yield* lineage(db, sessionID)).rootID
})

export const lineage = Effect.fn("SessionAgentTask.lineage")(function* (db: DB, sessionID: SessionSchema.ID) {
  const visited = new Set<SessionSchema.ID>()
  let current = sessionID
  while (!visited.has(current)) {
    visited.add(current)
    const row = yield* db
      .select({
        parentID: SessionTable.parent_id,
        agent: SessionTable.agent,
        metadata: SessionTable.metadata,
        workflow: sql<boolean>`json_type(${SessionTable.metadata}, '$.staticWorkflow') is not null or json_type(${SessionTable.metadata}, '$.dynamicWorkflow') is not null`,
      })
      .from(SessionTable)
      .where(eq(SessionTable.id, current))
      .get()
      .pipe(Effect.orDie)
    if (!row || row.workflow) return yield* new Conflict({ reason: "Messaging requires an ordinary conversation" })
    if (!row.parentID) return { rootID: current, depth: visited.size - 1 }
    const task = yield* latest(db, current)
    if (!task) {
      const binding = row.metadata?.teamTaskBinding
      if (
        typeof binding === "object" &&
        binding !== null &&
        "leadSessionID" in binding &&
        binding.leadSessionID === row.parentID &&
        "teamName" in binding &&
        typeof binding.teamName === "string" &&
        "listID" in binding &&
        typeof binding.listID === "string"
      ) {
        const lead = yield* db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, row.parentID))
          .get()
          .pipe(Effect.orDie)
        if (
          lead &&
          !lead.parent_id &&
          lead.metadata?.staticWorkflow === undefined &&
          lead.metadata?.dynamicWorkflow === undefined &&
          JSON.stringify(lead.metadata?.teamTaskBinding) === JSON.stringify(binding)
        )
          // Runtime admission separately requires current Team membership. This
          // durable boundary must remain replayable after runtime cleanup.
          return { rootID: current, depth: visited.size - 1 }
      }
    }
    if (!task || task.source.parentSessionID !== row.parentID || (row.agent !== null && row.agent !== task.agent))
      return yield* new Conflict({ reason: "Messaging requires an ordinary Task with its original owner" })
    current = row.parentID
  }
  return yield* new Conflict({ reason: "Invalid ordinary conversation ancestry" })
})

const validateSource = Effect.fn("SessionAgentTask.validateSource")(function* (db: DB, source: Source) {
  const message = yield* db
    .select({
      type: SessionMessageTable.type,
      sendMessage: sql<boolean>`exists (
      select 1 from json_each(${SessionMessageTable.data}, '$.content') part
      where json_extract(part.value, '$.type') = 'tool'
        and json_extract(part.value, '$.name') = 'SendMessage'
        and json_extract(part.value, '$.id') = ${source.toolCallID})`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, source.assistantMessageID),
        eq(SessionMessageTable.session_id, source.senderSessionID ?? source.parentSessionID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!message || message.type !== "assistant") return yield* Effect.die(new Conflict({ reason: "source-provenance" }))
  if (source.senderSessionID !== undefined) {
    if (yield* SessionInput.find(db, messageInputID({ ...source, sessionID: source.senderSessionID })))
      return yield* Effect.die(new Conflict({ reason: "Message source was already delivered to main" }))
    const sender = yield* ordinaryRoot(db, source.senderSessionID).pipe(Effect.orDie)
    const owner = yield* ordinaryRoot(db, source.parentSessionID).pipe(Effect.orDie)
    if (sender !== owner || !message.sendMessage)
      return yield* Effect.die(new Conflict({ reason: "sender-provenance" }))
  }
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
