import { Schema } from "effect"

export const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  hostname: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
})))

export * as FlockOwner from "./flock-owner"
