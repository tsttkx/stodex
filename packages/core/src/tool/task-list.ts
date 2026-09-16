export * as TaskListTool from "./task-list"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { TaskStore } from "../task-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskList"
export const Input = Schema.Struct({})
export const Output = Schema.Struct({
  tasks: Schema.Array(Schema.Struct({
    id: Schema.String,
    subject: Schema.String,
    status: TaskStore.Status,
    owner: Schema.String.pipe(Schema.optional),
    blockedBy: Schema.Array(Schema.String),
  })),
})
export type Output = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const tasks = yield* TaskStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "List all tasks in the current task list.",
        searchHint: "list all tasks",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [{ type: "text", text: output.tasks.length === 0 ? "No tasks found" : output.tasks.map((task) => `#${task.id} [${task.status}] ${task.subject}${task.owner ? ` (${task.owner})` : ""}${task.blockedBy.length > 0 ? ` [blocked by ${task.blockedBy.map((id) => `#${id}`).join(", ")}]` : ""}`).join("\n") }],
        execute: (_input, context) => Effect.gen(function* () {
          const scope = yield* tasks.forSession(context.sessionID)
          return yield* tasks.list(scope.listID).pipe(
            Effect.map((all) => {
              const visible = all.filter((task) => !task.metadata?._internal)
              const completed = new Set(visible.filter((task) => task.status === "completed").map((task) => task.id))
              return { tasks: visible.map((task) => ({ id: task.id, subject: task.subject, status: task.status, owner: task.owner, blockedBy: task.blockedBy.filter((id) => !completed.has(id)) })) }
            }),
            Effect.mapError((error) => new ToolFailure({ message: String(error) })),
          )
        }),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-list", layer, deps: [ToolRegistry.node, TaskStore.node] })
