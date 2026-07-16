import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { InstanceState } from "@/effect/instance-state"
import {
  listCoordinatorDeadLetters,
  resolveCoordinatorDeadLetter,
  resolveCoordinatorExecution,
  retryCoordinatorDeadLetter,
} from "./coordinator-state"

const Parameters = Schema.Struct({
  action: Schema.optional(Schema.Union([Schema.Literal("list"), Schema.Literal("retry"), Schema.Literal("resolve")])),
  outbox_id: Schema.optional(Schema.String),
  resolution: Schema.optional(Schema.String),
  include_resolved: Schema.optional(Schema.Boolean),
})

type Metadata = { deadLetters: number; changed: boolean }

export const CoordinatorOperationsTool = Tool.define(
  "coordinator_operations",
  Effect.succeed({
    description:
      "Inspect and operate this execution's durable coordinator dead-letter queue. Retry is safe and idempotent; resolve requires an explicit operator reason.",
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const execution = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
        if (!execution) {
          return {
            title: "coordinator_operations",
            metadata: { deadLetters: 0, changed: false },
            output: "当前会话没有绑定执行实例。",
          }
        }
        const action = params.action ?? "list"
        if (action === "retry") {
          if (!params.outbox_id) throw new Error("action=retry requires outbox_id")
          const changed = retryCoordinatorDeadLetter(execution, params.outbox_id)
          return {
            title: `coordinator_operations: retry ${params.outbox_id}`,
            metadata: { deadLetters: listCoordinatorDeadLetters(execution).length, changed },
            output: changed
              ? `死信 ${params.outbox_id} 已重新入队，Reactor 将自动重试。`
              : `死信 ${params.outbox_id} 不存在、已解决或不属于当前执行实例。`,
          }
        }
        if (action === "resolve") {
          if (!params.outbox_id) throw new Error("action=resolve requires outbox_id")
          if (!params.resolution?.trim()) throw new Error("action=resolve requires a non-empty resolution")
          const changed = resolveCoordinatorDeadLetter(execution, params.outbox_id, params.resolution)
          return {
            title: `coordinator_operations: resolve ${params.outbox_id}`,
            metadata: { deadLetters: listCoordinatorDeadLetters(execution).length, changed },
            output: changed
              ? `死信 ${params.outbox_id} 已人工关闭：${params.resolution.trim().slice(0, 500)}`
              : `死信 ${params.outbox_id} 不存在、已解决或不属于当前执行实例。`,
          }
        }

        const records = listCoordinatorDeadLetters(execution, params.include_resolved)
        return {
          title: `coordinator_operations: ${records.length} dead letters`,
          metadata: { deadLetters: records.filter((record) => !record.resolved_at).length, changed: false },
          output:
            records.length === 0
              ? "当前执行实例没有死信。"
              : records
                  .map(
                    (record) =>
                      `- ${record.id} [${record.kind}] attempts=${record.attempts}${record.resolved_at ? " resolved" : ""}\n  ${record.last_error ?? "无错误详情"}${record.resolution ? `\n  处理：${record.resolution}` : ""}`,
                  )
                  .join("\n"),
        }
      }),
  } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>),
)
