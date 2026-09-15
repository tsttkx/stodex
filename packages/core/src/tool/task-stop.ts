export * as TaskStopTool from "./task-stop"

import { Effect, Layer, Schema } from "effect"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { makeLocationNode } from "../effect/app-node"
import { SessionAgentTask } from "../session/agent-task"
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

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const jobs = yield* BackgroundJob.Service
    const database = yield* Database.Service
    yield* tools
      .register({
        [name]: Tool.make({
          description: "Stop a running background Task.",
          searchHint: "stop background shell monitor subagent",
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{
            type: "text",
            text: output.stopped
              ? `Stopped task ${output.task_id}.${output.command ? `\nCommand: ${output.command}` : ""}`
              : `Task ${output.task_id} is not running. No live execution was stopped.`,
          }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const current = yield* jobs.get(input.task_id)
              if (!current) {
                const saved = yield* SessionAgentTask.get(database.db, input.task_id)
                if (!saved || saved.source.parentSessionID !== context.sessionID)
                  return yield* Effect.fail(new Tool.Failure({ message: `Unknown task: ${input.task_id}` }))
                if (saved.state !== "settled" || !saved.outcome || saved.deliveryError)
                  return yield* Effect.fail(new Tool.Failure({
                    message: `Task ${input.task_id} has no live execution owner in this process. No execution was stopped; saved Task state is ${saved.state} and remains unsettled.${saved.deliveryError ? ` Settlement error: ${saved.deliveryError}` : ""}`,
                  }))
                return { task_id: input.task_id, stopped: false }
              }
              const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
              if (typeof owner !== "string" || owner !== context.sessionID)
                return yield* Effect.fail(new Tool.Failure({ message: `Unknown task: ${input.task_id}` }))
              if (current.status !== "running" && current.settlement === undefined)
                return { task_id: input.task_id, stopped: false }
              const result =
                current.settlement?.state === "failed"
                  ? yield* jobs.retrySettlement(input.task_id)
                  : yield* jobs.cancel(input.task_id)
              if (result?.settlement)
                return yield* Effect.fail(
                  new Tool.Failure({
                    message: `Task ${input.task_id} remains unsettled: ${result.settlement.error ?? "task cleanup or persistence is still pending"}`,
                  }),
                )
              return {
                task_id: input.task_id,
                stopped: result?.status === "cancelled",
                ...(typeof current.metadata?.command === "string" ? { command: current.metadata.command } : {}),
              }
            }),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-stop", layer, deps: [ToolRegistry.node, BackgroundJob.node, Database.node] })
