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
  assistantMessageID: SessionMessage.ID,
  toolCallID: Schema.String,
})
export type Source = typeof Source.Type

export const Outcome = Schema.Struct({
  status: Schema.Literals(["completed", "failed", "cancelled"]),
  reason: Schema.String,
  resultMessageID: SessionMessage.ID.pipe(optional),
  text: Schema.String.pipe(optional),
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
  query: Schema.Struct({
    contextMode: Schema.Literals(["fresh", "fork"]).pipe(optional),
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

export const Receipt = Schema.Struct({
  inputID: SessionMessage.ID,
  taskID: Schema.String,
  childID: SessionID,
  source: Source,
  prompt: Prompt,
  delivery: SessionDelivery.Delivery,
})
export type Receipt = typeof Receipt.Type
