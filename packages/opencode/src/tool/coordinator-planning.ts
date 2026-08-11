import { Effect, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import {
  coordinatorSessionScope,
  enqueueCoordinatorMainNotification,
  resolveCoordinatorExecution,
} from "./coordinator-state"
import * as Tool from "./tool"

const Parameters = Schema.Struct({
  action: Schema.Literal("notify_main"),
  kind: Schema.Literals(["completed", "failed"]),
  message: Schema.String,
})

type Metadata = {
  executionID: string
  planningSessionID: string
  action: "notify_main"
}

export const CoordinatorPlanningTool = Tool.define(
  "coordinator_planning",
  Effect.gen(function* () {
    const sessions = yield* Session.Service

    return {
      description:
        "Persist a Static Workflow planning decision into the root Main session without starting a Main model turn. Only the bound background coordinator session may call this tool.",
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const execution = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
          if (!execution) throw new Error("当前会话没有绑定 Static Workflow 执行实例")
          const message = params.message.trim()
          if (!message) throw new Error("coordinator_planning requires a non-empty message")

          const planning = coordinatorSessionScope(instance.directory, ctx.sessionID)
          if (!planning || planning.execution_id !== execution.id || planning.role !== "coordinator") {
            throw new Error("只有当前执行的后台 coordinator 会话可以向 Main 冒泡 planning 事件")
          }
          const status = params.kind
          const current = yield* sessions.get(ctx.sessionID).pipe(Effect.orDie)
          const metadata = record(current.metadata)
          yield* sessions.setMetadata({
            sessionID: ctx.sessionID,
            metadata: {
              ...metadata,
              staticWorkflow: {
                ...record(metadata.staticWorkflow),
                status: params.kind,
              },
            },
          })
          enqueueCoordinatorMainNotification(execution, {
            notification_id: `${execution.id}:planning:${ctx.callID}`,
            status,
            text: [
              `<coordinator-event execution="${execution.id}" status="${params.kind}">`,
              `<!--planning-session:${ctx.sessionID}-->`,
              message,
              "</coordinator-event>",
            ].join("\n"),
          })
          return {
            title: `Static Workflow ${params.kind}`,
            metadata: { executionID: execution.id, planningSessionID: ctx.sessionID, action: params.action },
            output: "事件已持久投递到主会话；当前 planning 会话不会触发主 Agent 回合。",
          }
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
