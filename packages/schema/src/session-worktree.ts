export * as SessionWorktree from "./session-worktree"

import { Schema } from "effect"

export const Enter = Schema.Struct({ name: Schema.optional(Schema.String), path: Schema.optional(Schema.String) })
export type Enter = typeof Enter.Type
export const Exit = Schema.Struct({ keep: Schema.optional(Schema.Boolean) })
export type Exit = typeof Exit.Type
export const Result = Schema.Struct({
  directory: Schema.String,
  worktree: Schema.String,
  retained: Schema.Boolean,
  message: Schema.String,
})
export type Result = typeof Result.Type
