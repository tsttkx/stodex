export * as TodoWriteTool from "./todowrite"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { PermissionV2 } from "../permission"
import { SessionTodo } from "../session/todo"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "todowrite"

export const Input = Schema.Struct({
  todos: Schema.Array(SessionTodo.Info).annotate({ description: "The updated todo list" }),
})

export const Output = Schema.Struct({
  todos: Schema.Array(SessionTodo.Info),
})
export type Output = typeof Output.Type

// Claude TodoWriteTool.mapToolResultToToolResultBlockParam.
export const toModelOutput = (_output: Output) => "Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable"

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const todos = yield* SessionTodo.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        [name]: Tool.make({
          description: `Create and maintain the visible task list for the current coding session.
Use proactively for complex multi-step work, multiple user requests, or when the user asks for a todo list.
Skip trivial single-step tasks and purely conversational or informational replies.
Send the complete updated list each time. Mark the current task in_progress before starting it, keep only one task in_progress at a time, and mark each task completed as soon as it is done. Keep blocked or unfinished work pending or in_progress; do not mark it completed.
Use this tool to update the user's progress display, rather than only writing a checklist in your reply.`,
          searchHint: "manage the session task checklist",
          shouldDefer: true,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: toModelOutput(output) }],
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: name,
                resources: ["*"],
                save: ["*"],
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })
              // Claude TodoWriteTool clears the persistent list as soon as all
              // items are completed, while retaining the submitted tool result.
              yield* todos.update({ sessionID: context.sessionID, todos: input.todos.every((todo) => todo.status === "completed") ? [] : input.todos })
              return { todos: input.todos }
            }).pipe(Effect.mapError(() => new ToolFailure({ message: "Unable to update todos" }))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/todowrite",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, SessionTodo.node],
})
