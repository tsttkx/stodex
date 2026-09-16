export * as CrossSession from "./cross-session"

import { Schema } from "effect"
import { Agent } from "./agent"
import { optional } from "./schema"
import { Session } from "./session"
import { SessionMessage } from "./session-message"

export interface Receive extends Schema.Schema.Type<typeof Receive> {}
export const Receive = Schema.Struct({
  sender: Schema.Struct({
    sessionID: Session.ID,
    agent: Agent.ID,
    assistantMessageID: SessionMessage.ID,
    toolCallID: Schema.String,
  }),
  to: Schema.String,
  message: Schema.String,
  summary: optional(Schema.String),
  targetSessionID: Session.ID,
}).annotate({ identifier: "CrossSession.Receive" })

export interface Receipt extends Schema.Schema.Type<typeof Receipt> {}
export const Receipt = Schema.Struct({
  inputID: Schema.String,
  target: Schema.String,
  status: Schema.Literals(["delivered", "held", "refused"]),
  message: Schema.String,
}).annotate({ identifier: "CrossSession.Receipt" })

export interface Wake extends Schema.Schema.Type<typeof Wake> {}
export const Wake = Schema.Struct({ sessionID: Session.ID, inputID: SessionMessage.ID }).annotate({
  identifier: "CrossSession.Wake",
})
