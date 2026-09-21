export * as AgentView from "./agent-view"

import { Schema } from "effect"
import { Session } from "./session"
import { Agent } from "./agent"
import { Model } from "./model"
import { Permission } from "./permission"
import { SessionMessage } from "./session-message"
import { Question } from "./question"
import { optional } from "./schema"

export const Status = Schema.Literals(["working", "needs_input", "idle", "completed", "failed", "stopped"])
export type Status = typeof Status.Type

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.String,
  directory: Schema.String,
  sourceDirectory: Schema.String,
  status: Status,
  pinned: Schema.Boolean,
  connected: Schema.Boolean,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  error: optional(Schema.String),
  preview: optional(Schema.String),
}).annotate({ identifier: "AgentView.Info" })

export interface Dispatch extends Schema.Schema.Type<typeof Dispatch> {}
export const Dispatch = Schema.Struct({
  sessionID: optional(Session.ID),
  messageID: optional(SessionMessage.ID),
  directory: Schema.String,
  prompt: Schema.String,
  title: optional(Schema.String),
  agent: optional(Agent.ID),
  model: optional(Model.Ref),
  permissionMode: optional(Agent.PermissionMode),
  permissions: optional(Permission.Ruleset),
}).annotate({ identifier: "AgentView.Dispatch" })

export const Requests = Schema.Struct({
  questions: Schema.Array(Question.Request),
  permissions: Schema.Array(Permission.Request),
}).annotate({ identifier: "AgentView.Requests" })
export type Requests = typeof Requests.Type
export const Answer = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("question"), requestID: Question.ID, answers: Schema.Array(Question.Answer) }),
  Schema.Struct({ kind: Schema.Literal("permission"), requestID: Permission.ID, reply: Permission.Reply }),
]).annotate({ identifier: "AgentView.Answer" })
export type Answer = typeof Answer.Type
export const Peek = Schema.Struct({ info: Info, text: Schema.String, requests: optional(Requests) }).annotate({
  identifier: "AgentView.Peek",
})
export type Peek = typeof Peek.Type

export interface Fork extends Schema.Schema.Type<typeof Fork> {}
export const Fork = Schema.Struct({
  id: optional(Session.ID),
  messageID: optional(SessionMessage.ID),
  prompt: optional(Schema.String),
  title: optional(Schema.String),
}).annotate({ identifier: "AgentView.Fork" })
