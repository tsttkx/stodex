export * as TaskCreateTool from "./task-create"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Hook } from "../hook"
import { TaskStore } from "../task-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskCreate"
export const Input = Schema.Struct({
  subject: Schema.String,
  description: Schema.String,
  activeForm: Schema.String.pipe(Schema.optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
})
export const Output = Schema.Struct({ task: Schema.Struct({ id: Schema.String, subject: Schema.String }) })
export type Output = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const tasks = yield* TaskStore.Service
    const hooks = yield* Hook.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Create a pending task in the current task list for multi-step work. Reuse existing tasks when resuming work. After creation, use TaskUpdate to mark it in_progress before starting or delegating it, and update it as its work and verification finish. Creating or completing a background Agent does not update this task automatically.",
        searchHint: "create a task in the task list",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [{ type: "text", text: `Task #${output.task.id} created successfully: ${output.task.subject}` }],
        execute: (input, context) => Effect.gen(function* () {
          const scope = yield* tasks.forSession(context.sessionID)
          if (scope.team) {
            const team = scope.team
            const result = yield* tasks.createTeam({
              listID: scope.listID, subject: input.subject, description: input.description,
              activeForm: input.activeForm, status: "pending", blocks: [], blockedBy: [], metadata: input.metadata,
            }, (task) => hooks.taskCreated({
              sessionID: context.sessionID, taskID: task.id, taskSubject: task.subject, taskDescription: task.description,
              teamName: team.name, teammateName: team.members.find((member) => member.sessionID === context.sessionID)?.name,
            }).pipe(Effect.map((checked) => checked.blockingErrors.length
              ? checked.blockingErrors.map((error) => `TaskCreated hook feedback:\n${error}`).join("\n") : undefined)))
            if (result.error) return yield* new ToolFailure({ message: result.error })
            return { task: { id: result.task!.id, subject: result.task!.subject } }
          }
          return yield* tasks
            .create({
              listID: scope.listID,
              subject: input.subject,
              description: input.description,
              activeForm: input.activeForm,
              status: "pending",
              blocks: [],
              blockedBy: [],
              metadata: input.metadata,
            })
            .pipe(
              Effect.flatMap((task) =>
                hooks
                  .taskCreated({
                    sessionID: context.sessionID,
                    taskID: task.id,
                    taskSubject: task.subject,
                    taskDescription: task.description,
                    signal: undefined,
                  })
                  .pipe(
                    Effect.flatMap((result) => {
                      if (result.blockingErrors.length === 0)
                        return Effect.succeed({ task: { id: task.id, subject: task.subject } })
                      return tasks.remove({ listID: scope.listID, taskID: task.id }).pipe(
                        Effect.flatMap(() =>
                          Effect.fail(new ToolFailure({
                            message: result.blockingErrors
                              .map((error) => `TaskCreated hook feedback:\n${error}`)
                              .join("\n"),
                          })),
                        ),
                      )
                    }),
                  ),
              ),
              Effect.mapError((error) => (error instanceof ToolFailure ? error : new ToolFailure({ message: String(error) }))),
            )
        }),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-create", layer, deps: [ToolRegistry.node, TaskStore.node, Hook.node] })
