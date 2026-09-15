export * as TaskUpdateTool from "./task-update"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Hook } from "../hook"
import { TaskStore } from "../task-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskUpdate"
export const Input = Schema.Struct({
  taskId: Schema.String,
  subject: Schema.String.pipe(Schema.optional),
  description: Schema.String.pipe(Schema.optional),
  activeForm: Schema.String.pipe(Schema.optional),
  status: Schema.Union([TaskStore.Status, Schema.Literal("deleted")]).pipe(Schema.optional),
  addBlocks: Schema.Array(Schema.String).pipe(Schema.optional),
  addBlockedBy: Schema.Array(Schema.String).pipe(Schema.optional),
  owner: Schema.String.pipe(Schema.optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
})
export const Output = Schema.Struct({
  success: Schema.Boolean,
  taskId: Schema.String,
  updatedFields: Schema.Array(Schema.String),
  error: Schema.String.pipe(Schema.optional),
  statusChange: Schema.Struct({ from: Schema.String, to: Schema.String }).pipe(Schema.optional),
})
export type Output = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const tasks = yield* TaskStore.Service
    const hooks = yield* Hook.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Update a task, its status, metadata, ownership, or dependencies. Mark it in_progress before starting or delegating work. Review child Agent reports and update the corresponding task promptly; mark completed only when that task's required work and verification have passed. Keep blocked or unfinished work pending or in_progress. Do not postpone all updates until the final reply. Use the existing task ID from TaskCreate or TaskList.",
        searchHint: "update a task",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [{ type: "text", text: output.success ? `Task #${output.taskId} updated${output.updatedFields.length > 0 ? `: ${output.updatedFields.join(", ")}` : ""}` : `${output.error ?? "Unable to update task"}` }],
        execute: (input, context) =>
          Effect.gen(function* () {
            const listID = TaskStore.listID(context.sessionID)
            const current = yield* tasks.get({ listID, taskID: input.taskId })
            if (!current) return { success: false, taskId: input.taskId, updatedFields: [], error: "Task not found" }
            if (input.status === "deleted") {
              const deleted = yield* tasks.remove({ listID, taskID: input.taskId })
              return { success: deleted, taskId: input.taskId, updatedFields: deleted ? ["deleted"] : [], ...(deleted ? { statusChange: { from: current.status, to: "deleted" } } : { error: "Failed to delete task" }) }
            }
            const updatedFields: string[] = []
            const updates: { -readonly [K in keyof Omit<TaskStore.Info, "id">]?: Omit<TaskStore.Info, "id">[K] } = {}
            if (input.subject !== undefined && input.subject !== current.subject) { updates.subject = input.subject; updatedFields.push("subject") }
            if (input.description !== undefined && input.description !== current.description) { updates.description = input.description; updatedFields.push("description") }
            if (input.activeForm !== undefined && input.activeForm !== current.activeForm) { updates.activeForm = input.activeForm; updatedFields.push("activeForm") }
            if (input.owner !== undefined && input.owner !== current.owner) { updates.owner = input.owner; updatedFields.push("owner") }
            if (input.metadata !== undefined) {
              const metadata = { ...(current.metadata ?? {}) }
              for (const [key, value] of Object.entries(input.metadata)) {
                if (value === null) delete metadata[key]
                else metadata[key] = value
              }
              updates.metadata = metadata
              updatedFields.push("metadata")
            }
            const statusChange = input.status !== undefined && input.status !== current.status ? { from: current.status, to: input.status } : undefined
            if (input.status === "completed" && current.status !== "completed") {
              const result = yield* hooks.taskCompleted({
                sessionID: context.sessionID,
                taskID: current.id,
                taskSubject: current.subject,
                taskDescription: current.description,
              })
              if (result.blockingErrors.length > 0)
                return {
                  success: false,
                  taskId: input.taskId,
                  updatedFields: [],
                  error: result.blockingErrors.map((error) => `TaskCompleted hook feedback:\n${error}`).join("\n"),
                }
            }
            if (input.status !== undefined && input.status !== current.status) { updates.status = input.status; updatedFields.push("status") }
            if (Object.keys(updates).length > 0) yield* tasks.update({ listID, taskID: input.taskId, updates })
            if (input.addBlocks) {
              const newBlocks = input.addBlocks.filter((id) => !current.blocks.includes(id))
              for (const id of newBlocks) yield* tasks.block({ listID, from: input.taskId, to: id })
              if (newBlocks.length > 0) updatedFields.push("blocks")
            }
            if (input.addBlockedBy) {
              const newBlockedBy = input.addBlockedBy.filter((id) => !current.blockedBy.includes(id))
              for (const id of newBlockedBy) yield* tasks.block({ listID, from: id, to: input.taskId })
              if (newBlockedBy.length > 0) updatedFields.push("blockedBy")
            }
            return { success: true, taskId: input.taskId, updatedFields, ...(statusChange ? { statusChange } : {}) }
          }).pipe(Effect.mapError((error) => new ToolFailure({ message: String(error) }))),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-update", layer, deps: [ToolRegistry.node, TaskStore.node, Hook.node] })
