export * as WebHooks from "./web-hooks"

import { Schema } from "effect"
import { Hook } from "./hook"
import { optional } from "./schema"

export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  event: Schema.Literals(Object.keys(Hook.Info.fields) as (keyof Hook.Info)[]),
  matcher: Schema.String,
  source: Schema.Literals(["file", "inline"]),
  path: optional(Schema.String),
  config: Hook.Persisted,
}).annotate({ identifier: "WebHooks.Entry" })

export interface Result extends Schema.Schema.Type<typeof Result> {}
export const Result = Schema.Struct({
  disabled: Schema.Boolean,
  hooks: Schema.Array(Entry),
}).annotate({ identifier: "WebHooks.Result" })
