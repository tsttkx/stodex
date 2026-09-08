export * as CronCreateTool from "./cron-create"

import { Effect, Layer, Schema } from "effect"
import { Location } from "../location"
import { ScheduleStore } from "../schedule"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "CronCreate"
export const Input = Schema.Struct({
  cron: Schema.String,
  prompt: Schema.String,
  recurring: Schema.Boolean.pipe(Schema.optional),
  durable: Schema.Boolean.pipe(Schema.optional),
})
export const Output = Schema.Struct({
  id: Schema.String,
  humanSchedule: Schema.String,
  recurring: Schema.Boolean,
  durable: Schema.Boolean,
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const schedules = yield* ScheduleStore.Service
    const location = yield* Location.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Schedule a recurring or one-shot prompt.",
        searchHint: "schedule a recurring or one-shot prompt",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [
          {
            type: "text",
            text: output.recurring
              ? `Scheduled recurring job ${output.id} (${output.humanSchedule}). ${output.durable ? "Persisted durably." : "Session-only."}`
              : `Scheduled one-shot task ${output.id} (${output.humanSchedule}). ${output.durable ? "Persisted durably." : "Session-only."}`,
          },
        ],
        execute: (input, context) =>
          Effect.gen(function* () {
            const recurring = input.recurring ?? true
            const durable = input.durable ?? false
            if (!ScheduleStore.parseCronExpression(input.cron))
              return yield* Effect.fail(new Tool.Failure({ message: `Invalid cron expression '${input.cron}'` }))
            if (ScheduleStore.nextCronRunMs(input.cron, Date.now()) === undefined)
              return yield* Effect.fail(
                new Tool.Failure({ message: `Cron expression '${input.cron}' has no future run` }),
              )
            if ((yield* schedules.list()).length >= ScheduleStore.MAX_JOBS)
              return yield* Effect.fail(
                new Tool.Failure({ message: `Too many scheduled jobs (max ${ScheduleStore.MAX_JOBS})` }),
              )
            const task = yield* schedules.create({
              cron: input.cron,
              prompt: input.prompt,
              recurring,
              durable,
              sessionID: context.sessionID,
              directory: location.directory,
            })
            return {
              id: task.id,
              humanSchedule: ScheduleStore.cronToHuman(task.cron),
              recurring,
              durable,
            }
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
  name: "tool/cron-create",
  layer,
  deps: [ToolRegistry.node, ScheduleStore.node, Location.node],
})
