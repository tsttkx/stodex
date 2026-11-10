import { Schema } from "effect"
import { SessionID } from "@stodex-ai/schema/session-id"

export const Registration = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  hostID: Schema.String,
  sessionID: SessionID,
  pid: Schema.Number,
  url: Schema.String,
  directory: Schema.String,
  version: Schema.String,
  background: Schema.Boolean,
  idleClose: Schema.optional(Schema.Boolean),
  closing: Schema.optional(Schema.Boolean),
  runtimeSettledAt: Schema.optional(Schema.Number),
  shared: Schema.optional(Schema.Boolean),
  startedAt: Schema.Number,
  processStartedAt: Schema.optional(Schema.Number),
})
export type Registration = typeof Registration.Type
export const Secret = Schema.Struct({ hostID: Schema.String, password: Schema.String })
export const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Registration))
export const decodeSecret = Schema.decodeUnknownOption(Secret)
export const ClientLease = Schema.Struct({ hostID: Schema.String, clientID: Schema.String, expiresAt: Schema.Number })
export const decodeClientLease = Schema.decodeUnknownOption(ClientLease)
