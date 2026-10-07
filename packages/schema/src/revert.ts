export * as Revert from "./revert"

import { Schema } from "effect"
import { optional } from "./schema"
import { NonNegativeInt, RelativePath } from "./schema"
import { SessionMessage } from "./session-message"

export const FileDiff = Schema.Struct({
  path: RelativePath,
  status: Schema.Literals(["added", "modified", "deleted"]),
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  patch: Schema.String,
}).annotate({ identifier: "File.Diff" })
export interface FileDiff extends Schema.Schema.Type<typeof FileDiff> {}

export const State = Schema.Struct({
  messageID: SessionMessage.ID,
  boundary: Schema.Literals(["before", "after"]).pipe(optional),
  revision: Schema.String.pipe(optional),
  /** Frozen history order; later command output is not part of this rollback. */
  messageIDs: Schema.Array(SessionMessage.ID).pipe(optional),
  partIDs: Schema.Array(Schema.String).pipe(optional),
  restoreFiles: Schema.Boolean.pipe(optional),
  /** Actual project-relative paths preserved independently from a conversation-only move. */
  restorePaths: Schema.Array(RelativePath).pipe(optional),
  partID: Schema.String.pipe(optional),
  snapshot: Schema.String.pipe(optional),
  diff: Schema.String.pipe(optional),
  files: Schema.Array(FileDiff).pipe(optional),
}).annotate({ identifier: "Revert.State" })
export interface State extends Schema.Schema.Type<typeof State> {}

/** Recoverable filesystem maintenance owned by the Session, not a client. */
export const Preparation = Schema.Struct({
  snapshot: Schema.String.pipe(optional),
  paths: Schema.Array(RelativePath),
})
export interface Preparation extends Schema.Schema.Type<typeof Preparation> {}
