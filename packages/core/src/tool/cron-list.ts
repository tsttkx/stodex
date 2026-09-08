export * as CronListTool from "./cron-list"

import { Effect, Layer, Schema } from "effect"
import { ScheduleStore } from "../schedule"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "CronList"
export const Input = Schema.Struct({})
export const Output = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      cron: Schema.String,
      humanSchedule: Schema.String,
      prompt: Schema.String,
      recurring: Schema.Boolean,
      durable: Schema.Boolean,
    }),
  ),
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const schedules = yield* ScheduleStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "List scheduled cron jobs.",
        searchHint: "list active cron jobs",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [
          {
            type: "text",
            text:
              output.jobs.length === 0
                ? "No scheduled jobs."
                : output.jobs
                    .map(
                      (job) =>
                        `${job.id} — ${job.humanSchedule}${job.recurring ? " (recurring)" : " (one-shot)"}${job.durable ? " [durable]" : " [session-only]"}: ${job.prompt}`,
                    )
                    .join("\n"),
          },
        ],
        execute: (_input, context) =>
          schedules.list({ sessionID: context.sessionID }).pipe(
            Effect.map((tasks) => ({
              jobs: tasks.map((task) => ({
                id: task.id,
                cron: task.cron,
                humanSchedule: ScheduleStore.cronToHuman(task.cron),
                prompt: task.prompt,
                recurring: task.recurring ?? false,
                durable: task.durable ?? false,
              })),
            })),
            Effect.mapError((error) => new Tool.Failure({ message: String(error) })),
          ),
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/cron-list",
  layer,
  deps: [ToolRegistry.node, ScheduleStore.node],
})
