export * as TaskGetTool from "./task-get"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { TaskStore } from "../task-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskGet"
export const Input = Schema.Struct({ taskId: Schema.String })
export const Output = Schema.Struct({
  task: Schema.Union([
    Schema.Struct({
      id: Schema.String,
      subject: Schema.String,
      description: Schema.String,
      status: TaskStore.Status,
      blocks: Schema.Array(Schema.String),
      blockedBy: Schema.Array(Schema.String),
    }),
    Schema.Null,
  ]),
})
export type Output = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const tasks = yield* TaskStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Retrieve a task by ID.",
        searchHint: "retrieve a task by ID",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => {
          if (!output.task) return [{ type: "text", text: "Task not found" }]
          const lines = [`Task #${output.task.id}: ${output.task.subject}`, `Status: ${output.task.status}`, `Description: ${output.task.description}`]
          if (output.task.blockedBy.length > 0) lines.push(`Blocked by: ${output.task.blockedBy.map((id) => `#${id}`).join(", ")}`)
          if (output.task.blocks.length > 0) lines.push(`Blocks: ${output.task.blocks.map((id) => `#${id}`).join(", ")}`)
          return [{ type: "text", text: lines.join("\n") }]
        },
        execute: (input, context) => Effect.gen(function* () {
          const scope = yield* tasks.forSession(context.sessionID)
          return yield* tasks.get({ listID: scope.listID, taskID: input.taskId }).pipe(
            Effect.map((task) => ({ task: task ? { id: task.id, subject: task.subject, description: task.description, status: task.status, blocks: task.blocks, blockedBy: task.blockedBy } : null })),
            Effect.mapError((error) => new ToolFailure({ message: String(error) })),
          )
        }),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-get", layer, deps: [ToolRegistry.node, TaskStore.node] })
