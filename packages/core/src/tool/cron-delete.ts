export * as CronDeleteTool from "./cron-delete"

import { Effect, Layer, Schema } from "effect"
import { ScheduleStore } from "../schedule"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "CronDelete"
export const Input = Schema.Struct({ id: Schema.String })
export const Output = Schema.Struct({ id: Schema.String })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const schedules = yield* ScheduleStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Cancel a scheduled cron job by ID.",
        searchHint: "cancel a scheduled cron job",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [{ type: "text", text: `Cancelled job ${output.id}.` }],
        execute: (input, context) =>
          Effect.gen(function* () {
            const task = (yield* schedules.list({ sessionID: context.sessionID })).find((item) => item.id === input.id)
            if (!task)
              return yield* Effect.fail(new Tool.Failure({ message: `No scheduled job with id '${input.id}'` }))
            if (!(yield* schedules.remove({ id: input.id })))
              return yield* Effect.fail(new Tool.Failure({ message: `Unable to remove scheduled job '${input.id}'` }))
            return { id: task.id }
          }).pipe(
            Effect.mapError((error) =>
              error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
            ),
          ),
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/cron-delete",
  layer,
  deps: [ToolRegistry.node, ScheduleStore.node],
})
