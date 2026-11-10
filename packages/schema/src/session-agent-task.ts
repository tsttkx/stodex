export * as SessionAgentTask from "./session-agent-task"

import { Schema } from "effect"
import { optional, NonNegativeInt } from "./schema"
import { SessionID } from "./session-id"
import { SessionMessage } from "./session-message"
import { Prompt } from "./prompt"
import { SessionDelivery } from "./session-delivery"
import { Model } from "./model"

export const Source = Schema.Struct({
  parentSessionID: SessionID,
  /** The actual SendMessage caller; omitted for original Task admissions. */
  senderSessionID: SessionID.pipe(optional),
  assistantMessageID: SessionMessage.ID,
  toolCallID: Schema.String,
})
export type Source = typeof Source.Type

export const Worktree = Schema.Struct({
  directory: Schema.String,
  retained: Schema.Boolean,
  backgroundTaskIDs: Schema.Array(Schema.String).pipe(optional),
})
export type Worktree = typeof Worktree.Type

export const Outcome = Schema.Struct({
  status: Schema.Literals(["completed", "failed", "cancelled"]),
  cancellationSource: Schema.Literals(["agent", "user"]).pipe(optional),
  reason: Schema.String,
  resultMessageID: SessionMessage.ID.pipe(optional),
  text: Schema.String.pipe(optional),
  worktree: Worktree.pipe(optional),
  inputIDs: Schema.Array(SessionMessage.ID).pipe(optional),
  usage: Schema.Struct({
    inputTokens: NonNegativeInt,
    outputTokens: NonNegativeInt,
    reasoningTokens: NonNegativeInt,
    cacheReadTokens: NonNegativeInt,
    cacheWriteTokens: NonNegativeInt,
    toolUses: NonNegativeInt,
    durationMs: Schema.Finite,
  }).pipe(optional),
})
export type Outcome = typeof Outcome.Type

export const Notification = Schema.Struct({
  id: SessionMessage.ID,
  parentSessionID: SessionID,
  prompt: Prompt,
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
})
export type Notification = typeof Notification.Type

export const Task = Schema.Struct({
  taskID: Schema.String,
  childID: SessionID,
  source: Source,
  inputID: SessionMessage.ID,
  authorization: Schema.String,
  name: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  parentAgent: Schema.String.pipe(optional),
  /** Result delivery is independent of the original execution/permission owner. */
  reportTo: Schema.Struct({ sessionID: SessionID, taskID: Schema.String.pipe(optional) }).pipe(optional),
  query: Schema.Struct({
    interactive: Schema.Boolean.pipe(optional),
    background: Schema.Boolean.pipe(optional),
    /** Explicitly registered conversation-local name; display labels are not aliases. */
    name: Schema.String.pipe(optional),
    contextMode: Schema.Literals(["fresh", "fork"]).pipe(optional),
    isolation: Schema.Literal("worktree").pipe(optional),
    maxTurns: NonNegativeInt.pipe(optional),
    maxOutputTokens: NonNegativeInt.pipe(optional),
    model: Model.Ref.pipe(optional),
  }),
  state: Schema.Literals(["preparing", "running", "closing", "settled"]),
  outcome: Outcome.pipe(optional),
  deliveryError: Schema.String.pipe(optional),
  notification: Notification.pipe(optional),
  timeCreated: NonNegativeInt,
  timeUpdated: NonNegativeInt,
})
export type Task = typeof Task.Type

/** Read-only ordinary Task tree entry. Execution authorization and prompts stay private. */
export interface Member extends Schema.Schema.Type<typeof Member> {}
export const Member = Schema.Struct({
  taskID: Task.fields.taskID,
  childID: Task.fields.childID,
  parentID: SessionID,
  name: Task.fields.name,
  description: Task.fields.description,
  agent: Task.fields.agent,
  state: Task.fields.state,
  /** Observed execution in the responding host; older hosts omit this field. */
  active: Schema.Boolean.pipe(optional),
  background: Task.fields.query.fields.background,
  contextMode: Task.fields.query.fields.contextMode,
  timeCreated: Task.fields.timeCreated,
  timeUpdated: Task.fields.timeUpdated,
  outcome: Schema.Struct({
    status: Outcome.fields.status,
    reason: Outcome.fields.reason,
    resultMessageID: Outcome.fields.resultMessageID,
    cancellationSource: Outcome.fields.cancellationSource,
    durationMs: Schema.Finite.pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "SessionAgentTask.Member" })

export const Receipt = Schema.Struct({
  inputID: SessionMessage.ID,
  taskID: Schema.String,
  childID: SessionID,
  source: Source,
  prompt: Prompt,
  delivery: SessionDelivery.Delivery,
})
export type Receipt = typeof Receipt.Type
