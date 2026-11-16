export * as TaskStopTool from "./task-stop"

import { Effect, Layer, Schema } from "effect"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { makeLocationNode } from "../effect/app-node"
import { SessionAgentTask } from "../session/agent-task"
import { SessionBackgroundTask } from "../session/background-task"
import { SessionSchema } from "../session/schema"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskStop"
export const Input = Schema.Struct({ task_id: Schema.String })
export const Output = Schema.Struct({
  task_id: Schema.String,
  stopped: Schema.Boolean,
  command: Schema.String.pipe(Schema.optional),
})

export const make = Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const database = yield* Database.Service
  return Tool.make({
    description: "Stop a running background Task using its task ID or ordinary agent ID.",
    searchHint: "stop background shell monitor subagent",
    input: Input,
    output: Output,
    toModelOutput: ({ output }) => [
      {
        type: "text",
        text: output.stopped
          ? `Stopped task ${output.task_id}.${output.command ? `\nCommand: ${output.command}` : ""}`
          : `Task ${output.task_id} is not running. No live execution was stopped.`,
      },
    ],
    execute: (input, context) =>
      Effect.gen(function* () {
        const direct = yield* jobs.get(input.task_id)
        const saved = direct
          ? undefined
          : ((yield* SessionAgentTask.get(database.db, input.task_id)) ??
            (Schema.is(SessionSchema.ID)(input.task_id)
              ? yield* SessionAgentTask.latest(database.db, input.task_id)
              : undefined))
        const taskID = saved?.source.parentSessionID === context.sessionID ? saved.taskID : input.task_id
        const current = direct ?? (taskID === input.task_id ? undefined : yield* jobs.get(taskID))
        if (!current) {
          const shell = saved
            ? undefined
            : yield* SessionBackgroundTask.get(database.db, context.sessionID, input.task_id)
          if (shell?.outcome) return { task_id: shell.taskID, stopped: false }
          if (shell)
            return yield* Effect.fail(
              new Tool.Failure({
                message: `Task ${shell.taskID} has no live execution owner in this process. No process was stopped.${shell.outputFile ? ` Read the saved output at ${shell.outputFile}.` : ''} Completion and exit status are unknown.`,
              }),
            )
          if (!saved || saved.source.parentSessionID !== context.sessionID)
            return yield* Effect.fail(new Tool.Failure({ message: `Unknown task: ${input.task_id}` }))
          if (!saved.outcome)
            return yield* Effect.fail(
              new Tool.Failure({
                message: `Task ${saved.taskID} has no live execution owner in this process. No execution was stopped; saved Task state is ${saved.state} and remains unsettled.${saved.deliveryError ? ` Settlement error: ${saved.deliveryError}` : ""}`,
              }),
            )
          return { task_id: saved.taskID, stopped: false }
        }
        const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
        if (typeof owner !== "string" || owner !== context.sessionID)
          return yield* Effect.fail(new Tool.Failure({ message: `Unknown task: ${input.task_id}` }))
        if (current.status !== "running") return { task_id: current.id, stopped: false }
        const result =
          current.settlement?.state === "failed"
            ? yield* jobs.retrySettlement(current.id)
            : yield* jobs.cancel(current.id, "agent")
        if (result?.status === "running" && result.settlement)
          return yield* Effect.fail(
            new Tool.Failure({
              message: `Task ${current.id} remains unsettled: ${result.settlement.error ?? "task cleanup or persistence is still pending"}`,
            }),
          )
        return {
          task_id: current.id,
          stopped: result?.status === "cancelled",
          ...(typeof current.metadata?.command === "string" ? { command: current.metadata.command } : {}),
        }
      }),
  })
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    yield* tools.register({ [name]: yield* make }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/task-stop",
  layer,
  deps: [ToolRegistry.node, BackgroundJob.node, Database.node],
})
