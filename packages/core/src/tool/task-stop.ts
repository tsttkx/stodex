export * as TaskStopTool from "./task-stop"

import { Effect, Layer, Schema } from "effect"
import { BackgroundJob } from "../background-job"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TaskStop"
export const Input = Schema.Struct({ task_id: Schema.String })
export const Output = Schema.Struct({ task_id: Schema.String, stopped: Schema.Boolean, command: Schema.String.pipe(Schema.optional) })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const jobs = yield* BackgroundJob.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Stop a running background Task.",
        searchHint: "stop background shell monitor subagent",
        input: Input,
        output: Output,
        execute: (input, context) =>
          Effect.gen(function* () {
            const current = yield* jobs.get(input.task_id)
            if (!current) return { task_id: input.task_id, stopped: false }
            if (current.status !== "running") return { task_id: input.task_id, stopped: false }
            const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
            if (typeof owner !== "string" || owner !== context.sessionID)
              return { task_id: input.task_id, stopped: false }
            const result = yield* jobs.cancel(input.task_id)
            return { task_id: input.task_id, stopped: result?.status === "cancelled",
              ...(typeof current.metadata?.command === "string" ? { command: current.metadata.command } : {}),
            }
          }),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-stop", layer, deps: [ToolRegistry.node, BackgroundJob.node] })
