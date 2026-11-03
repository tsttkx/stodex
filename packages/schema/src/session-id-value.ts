import { descending } from "./identifier"
import type { SessionID } from "./session-id"

export function create(): SessionID {
  return make("ses_" + descending())
}

export function make(value: string): SessionID {
  // This is the schema's string/prefix check, not the host filename check.
  // Invalid input still uses the schema so its structured error stays identical.
  if (typeof value === "string" && value.startsWith("ses")) return value as SessionID
  const { SessionID } = require("./session-id") as typeof import("./session-id")
  return SessionID.make(value)
}

export * as SessionIDValue from "./session-id-value"
