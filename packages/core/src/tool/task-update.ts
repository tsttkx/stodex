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
            const scope = yield* tasks.forSession(context.sessionID)
            const listID = scope.listID
            const current = yield* tasks.get({ listID, taskID: input.taskId })
            if (!current) return { success: false, taskId: input.taskId, updatedFields: [], error: "Task not found" }
            if (scope.team) {
              const member = scope.team.members.find((member) => member.sessionID === context.sessionID)
              if (!member) return { success: false, taskId: input.taskId, updatedFields: [], error: "Team member not found" }
              if (input.owner && !scope.team.members.some((member) => member.name === input.owner))
                return { success: false, taskId: input.taskId, updatedFields: [], error: `Unknown team task owner: ${input.owner}` }
              const lead = scope.team.leadSessionID === context.sessionID
              if (!lead && current.owner && current.owner !== member.name)
                return { success: false, taskId: input.taskId, updatedFields: [], error: `Task is already claimed by owner ${current.owner}` }
              if (input.status === "completed" && current.status !== "completed") {
                const checked = yield* hooks.taskCompleted({ sessionID: context.sessionID, taskID: current.id,
                  taskSubject: input.subject ?? current.subject, taskDescription: input.description ?? current.description,
                  teamName: scope.team.name, teammateName: member.name })
                if (checked.blockingErrors.length)
                  return { success: false, taskId: input.taskId, updatedFields: [], error: checked.blockingErrors.map((error) => `TaskCompleted hook feedback:\n${error}`).join("\n") }
              }
              const changed = yield* tasks.updateTeam({
                listID, taskID: input.taskId, actor: member.name, lead,
                remove: input.status === "deleted",
                expected: input.status === "completed" ? current : undefined,
                updates: {
                  ...(input.subject !== undefined ? { subject: input.subject } : {}),
                  ...(input.description !== undefined ? { description: input.description } : {}),
                  ...(input.activeForm !== undefined ? { activeForm: input.activeForm } : {}),
                  ...(input.status !== undefined && input.status !== "deleted" ? { status: input.status } : {}),
                  ...(input.owner !== undefined ? { owner: input.owner } : !lead && input.status === "in_progress" ? { owner: member.name } : {}),
                },
                metadata: input.metadata, addBlocks: input.addBlocks, addBlockedBy: input.addBlockedBy,
              })
              if (changed.error) return { success: false, taskId: input.taskId, updatedFields: [], error: changed.error }
              if (changed.deleted) return { success: true, taskId: input.taskId, updatedFields: ["deleted"], statusChange: { from: changed.previous!.status, to: "deleted" } }
              const updatedFields = ["subject", "description", "activeForm", "status", "owner", "metadata", "blocks", "blockedBy"].filter((key) =>
                JSON.stringify(changed.previous?.[key as keyof TaskStore.Info]) !== JSON.stringify(changed.task?.[key as keyof TaskStore.Info]),
              )
              return { success: true, taskId: input.taskId, updatedFields,
                ...(changed.previous!.status !== changed.task!.status ? { statusChange: { from: changed.previous!.status, to: changed.task!.status } } : {}),
              }
            }
            if (input.status === "deleted") {
              const deleted = yield* tasks.remove({ listID, taskID: input.taskId })
              return { success: deleted, taskId: input.taskId, updatedFields: deleted ? ["deleted"] : [], ...(deleted ? { statusChange: { from: current.status, to: "deleted" } } : { error: "Failed to delete task" }) }
            }
            for (const id of new Set([...(input.addBlocks ?? []), ...(input.addBlockedBy ?? [])])) {
              if (id === input.taskId) return { success: false, taskId: input.taskId, updatedFields: [], error: "A task cannot depend on itself" }
              if (!(yield* tasks.get({ listID, taskID: id })))
                return { success: false, taskId: input.taskId, updatedFields: [], error: `Task dependency not found: ${id}` }
            }
            const updatedFields: string[] = []
            const updates: { -readonly [K in keyof Omit<TaskStore.Info, "id">]?: Omit<TaskStore.Info, "id">[K] } = {}
            if (input.subject !== undefined && input.subject !== current.subject) { updates.subject = input.subject; updatedFields.push("subject") }
            if (input.description !== undefined && input.description !== current.description) { updates.description = input.description; updatedFields.push("description") }
            if (input.activeForm !== undefined && input.activeForm !== current.activeForm) { updates.activeForm = input.activeForm; updatedFields.push("activeForm") }
            if (input.owner !== undefined && input.owner !== current.owner) { updates.owner = input.owner; updatedFields.push("owner") }
            if (input.metadata !== undefined) {
              updatedFields.push("metadata")
            }
            const statusChange = input.status !== undefined && input.status !== current.status ? { from: current.status, to: input.status } : undefined
            if (input.status === "completed" && current.status !== "completed") {
              const result = yield* hooks.taskCompleted({
                sessionID: context.sessionID,
                taskID: current.id,
                taskSubject: input.subject ?? current.subject,
                taskDescription: input.description ?? current.description,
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
            if (input.addBlocks?.some((id) => !current.blocks.includes(id))) updatedFields.push("blocks")
            if (input.addBlockedBy?.some((id) => !current.blockedBy.includes(id))) updatedFields.push("blockedBy")
            if (updatedFields.length > 0) {
              const changed = yield* tasks.update({
                listID, taskID: input.taskId, updates, metadata: input.metadata,
                expected: input.status === "completed" ? current : undefined,
                addBlocks: input.addBlocks, addBlockedBy: input.addBlockedBy,
              })
              if (!changed) return {
                success: false, taskId: input.taskId, updatedFields: [],
                error: "Task or one of its dependencies changed or was removed during update; read it again before updating",
              }
            }
            return { success: true, taskId: input.taskId, updatedFields, ...(statusChange ? { statusChange } : {}) }
          }).pipe(Effect.mapError((error) => new ToolFailure({ message: String(error) }))),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-update", layer, deps: [ToolRegistry.node, TaskStore.node, Hook.node] })
