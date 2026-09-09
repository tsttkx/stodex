export * as TaskList from "./task-list"

import { Schema } from "effect"
import { Event } from "./event"
import { optional } from "./schema"

export const Status = Schema.Literals(["pending", "in_progress", "completed"]).annotate({ identifier: "TaskList.Status" })
export type Status = typeof Status.Type

export const Task = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  description: Schema.String,
  activeForm: optional(Schema.String),
  owner: optional(Schema.String),
  status: Status,
  blocks: Schema.Array(Schema.String),
  blockedBy: Schema.Array(Schema.String),
  metadata: optional(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: "TaskList.Task" })
export interface Task extends Schema.Schema.Type<typeof Task> {}

export const Snapshot = Schema.Struct({
  listID: Schema.String,
  tasks: Schema.Array(Task),
}).annotate({ identifier: "TaskList.Snapshot" })
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

export const Updated = Event.define({
  // Current task-store invalidation, shared with the TUI compatibility stream.
  type: "task.list.updated",
  schema: { listID: Schema.String },
})
export const Definitions = Event.inventory(Updated)
