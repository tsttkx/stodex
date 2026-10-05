import { Cause, Effect, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import {
  coordinatorSessionScope,
  enqueueCoordinatorMainNotification,
  getCoordinatorExecution,
  resolveCoordinatorExecution,
  withCoordinatorProcessLock,
} from "./coordinator-state"
import { TaskTool } from "./task"
import { Tool } from "./tool"

const Parameters = Schema.Struct({
  action: Schema.Literal("notify_main"),
  kind: Schema.Literal("failed"),
  message: Schema.String,
  repair_role: Schema.optional(Schema.Union([Schema.Literal("intake"), Schema.Literal("architect")])).annotate({
    description:
      "Planning repair owner: intake for requirements, manifest or delivery paths (default); architect for blueprint or task-graph errors. Existing permissions and confirmation gates still apply.",
  }),
})

type Metadata = {
  executionID: string
  planningSessionID: string
  action: "notify_main"
  status: "recovering" | "failed" | "cancelled"
  recoveryAttempt?: number
  sessionId?: string
  sessionTurnBoundary?: boolean
}

type RecoveryAttempt = {
  callID: string
  role: "intake" | "architect"
  message: string
  sessionID?: string
  error?: string
}

export const CoordinatorPlanningTool = Tool.define(
  "coordinator_planning",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const task = yield* TaskTool

    return {
      description:
        "Recover a Static Workflow planning failure through its existing Intake or Architect task (at most two attempts), then persist the concrete failure to Main if recovery is exhausted. Running planning children are awaited without duplicate dispatch. Only the bound background coordinator may call this tool. Missing user information or confirmation must use question instead.",
      parameters: Parameters,
      execute: (
        params: Schema.Schema.Type<typeof Parameters>,
        ctx: Tool.Context<Metadata>,
      ): Effect.Effect<Tool.ExecuteResult<Metadata>> =>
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
          if (ctx.abort.aborted) return yield* Effect.interrupt
          const callID = ctx.callID ?? ctx.messageID
          const role = params.repair_role ?? "intake"
          const initial = yield* sessions.get(ctx.sessionID).pipe(Effect.orDie)
          const recovery = record(record(initial.metadata?.staticWorkflow).planningRecovery)
          const attempts = recoveryAttempts(recovery.attempts)
          // Permission may wait for user input; never hold the execution control lock while waiting.
          const authorize =
            execution.status === "paused" &&
            execution.last_resumed_revision === 0 &&
            !recovery.failureCallID &&
            attempts.length < 2 &&
            !attempts.some((attempt) => attempt.callID === callID) &&
            !(yield* background.list()).some(
              (job) =>
                job.status === "running" &&
                job.metadata?.parentSessionId === ctx.sessionID &&
                job.metadata?.coordinator_execution === execution.id,
            )
          if (authorize)
            yield* ctx.ask({
              permission: "task",
              patterns: [role],
              always: ["*"],
              metadata: { description: "Repair Static Workflow planning", subagent_type: role },
            })
          return yield* withCoordinatorProcessLock(execution)(
            Effect.gen(function* () {
              if (ctx.abort.aborted) return yield* Effect.interrupt
              const latest = getCoordinatorExecution(instance.directory, execution.id)
              if (!latest) throw new Error("Static Workflow execution no longer exists")
              const base = { executionID: execution.id, planningSessionID: ctx.sessionID, action: params.action }
              if (["cancelling", "cancelled", "completed"].includes(latest.status)) {
                return {
                  title: "Static Workflow stopped",
                  metadata: { ...base, status: "cancelled" as const },
                  output: `执行处于 ${latest.status}，未启动修复或发送失败通知。`,
                }
              }
              const current = yield* sessions.get(ctx.sessionID).pipe(Effect.orDie)
              const metadata = record(current.metadata)
              const workflow = record(metadata.staticWorkflow)
              const recovery = record(workflow.planningRecovery)
              const attempts = recoveryAttempts(recovery.attempts)
              const previous = attempts.find((attempt) => attempt.callID === callID)
              if (previous) {
                return {
                  title: "Static Workflow recovery",
                  metadata: {
                    ...base,
                    status: "recovering" as const,
                    recoveryAttempt: attempts.indexOf(previous) + 1,
                    ...(previous.sessionID ? { sessionId: previous.sessionID, sessionTurnBoundary: true } : {}),
                  },
                  output: previous.error
                    ? `本次修复派发已失败，未重复派发：${previous.error}`
                    : "本次修复已登记，未重复派发。等待原修复任务的完成通知，再按原流程继续。",
                }
              }
              if (latest.status === "paused" && latest.last_resumed_revision === 0 && !recovery.failureCallID) {
                const children = (yield* sessions.children(ctx.sessionID)).filter((child) => {
                  const scope = coordinatorSessionScope(instance.directory, child.id)
                  return scope?.execution_id === execution.id && (scope.role === "intake" || scope.role === "architect")
                })
                const running = (yield* background.list()).find(
                  (job) => job.status === "running" && children.some((child) => child.id === job.id),
                )
                if (running) {
                  return {
                    title: "Static Workflow recovery",
                    metadata: {
                      ...base,
                      status: "recovering" as const,
                      sessionId: running.id,
                      sessionTurnBoundary: true,
                      recoveryAttempt: attempts.length,
                    },
                    output: "规划子任务仍在运行；等待其完成通知，未重复派发或消耗修复次数。",
                  }
                }
                if (attempts.length < 2) {
                  if (!authorize)
                    return {
                      title: "Static Workflow recovery",
                      metadata: { ...base, status: "recovering" as const, recoveryAttempt: attempts.length },
                      output: "规划子任务状态已变化，按其完成通知继续；本次未重复派发。",
                    }
                  const child = children
                    .filter((child) => coordinatorSessionScope(instance.directory, child.id)?.role === role)
                    .sort((left, right) => right.time.created - left.time.created)[0]
                  const attempt: RecoveryAttempt = { callID, role, message }
                  const save = () =>
                    sessions.setMetadata({
                      sessionID: ctx.sessionID,
                      metadata: {
                        ...metadata,
                        staticWorkflow: {
                          ...workflow,
                          status: "running",
                          planningRecovery: { attempts: [...attempts, attempt] },
                        },
                      },
                    })
                  // Reserve before dispatch: a repeated tool call must never launch the repair twice.
                  yield* save()
                  const definition = yield* task.init()
                  const request = child
                    ? undefined
                    : (yield* sessions.messages({ sessionID: ctx.sessionID }).pipe(Effect.orDie)).find(
                        (message) => message.info.role === "user",
                      )
                  const dispatched = yield* definition
                    .execute(
                      {
                        description: role === "intake" ? "Repair planning inputs" : "Repair workflow blueprint",
                        subagent_type: role,
                        ...(child ? { task_id: child.id } : {}),
                        prompt: [
                          ...(request
                            ? [request.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")]
                            : []),
                          `这是当前 Static Workflow 的第 ${attempts.length + 1}/2 次自动规划修复。`,
                          `协调器报告的问题：\n${message}`,
                          "检查已有需求、Manifest 和蓝图，修复你负责的文件或规划输入；不要原样重试已知无效方案。",
                          "实例内部 plan/artifact/log 是审计材料，不是 Manifest deliverables；项目交付 outputs 不得指向 .stodex。",
                          "不得替代其他角色、扩大交付范围或绕过用户确认。若缺少真实用户信息，返回 blocked/open_questions，由 coordinator 使用 question 询问。",
                          "报告实际修改、验证结果及仍存在的问题；完成通知将交回原 coordinator 继续既有流程。",
                        ].join("\n\n"),
                      },
                      {
                        ...ctx,
                        // This dispatch is already inside the execution mutex.
                        // Task must not acquire the same non-reentrant lock again.
                        extra: { ...ctx.extra, bypassAgentCheck: false, coordinatorPlanningLock: execution.id },
                        metadata: () => Effect.void,
                        ask: (request) =>
                          request.permission === "task" && request.patterns.length === 1 && request.patterns[0] === role
                            ? Effect.void
                            : ctx.ask(request),
                      },
                    )
                    .pipe(
                      Effect.tap((result) =>
                        Effect.sync(() => {
                          attempt.sessionID = result.metadata.sessionId
                        }),
                      ),
                      Effect.onExit((exit) => {
                        if (exit._tag === "Failure") attempt.error = String(Cause.squash(exit.cause)).slice(0, 4_000)
                        return save()
                      }),
                    )
                  return {
                    title: "Static Workflow recovery",
                    metadata: {
                      ...dispatched.metadata,
                      ...base,
                      status: "recovering" as const,
                      recoveryAttempt: attempts.length + 1,
                    },
                    output: `已自动派发第 ${attempts.length + 1}/2 次规划修复。等待子任务完成通知，再继续 Intake → Architect → 用户确认 → 发布流程。\n${dispatched.output}`,
                  }
                }
              }
              const failureCallID = typeof recovery.failureCallID === "string" ? recovery.failureCallID : callID
              const failure =
                typeof recovery.message === "string"
                  ? recovery.message
                  : [
                      ...(attempts.length
                        ? [
                            `自动规划修复已尝试 ${attempts.length}/2 次，仍未解决。`,
                            ...attempts.map(
                              (attempt, index) =>
                                `修复 ${index + 1} (${attempt.role})：${attempt.message}${attempt.error ? `\n派发错误：${attempt.error}` : ""}`,
                            ),
                          ]
                        : []),
                      message,
                    ].join("\n\n")
              yield* sessions.setMetadata({
                sessionID: ctx.sessionID,
                metadata: {
                  ...metadata,
                  staticWorkflow: {
                    ...workflow,
                    status: "failed",
                    planningRecovery: { attempts, failureCallID, message: failure },
                  },
                },
              })
              enqueueCoordinatorMainNotification(execution, {
                notification_id: `${execution.id}:planning:${failureCallID}`,
                status: "failed",
                text: [
                  `<coordinator-event execution="${execution.id}" status="failed">`,
                  `<!--planning-session:${ctx.sessionID}-->`,
                  failure,
                  "</coordinator-event>",
                ].join("\n"),
              })
              return {
                title: "Static Workflow failed",
                metadata: { ...base, status: "failed" as const },
                output: "事件已持久投递到主会话；当前 planning 会话不会触发主 Agent 回合。",
              }
            }),
          )
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function recoveryAttempts(value: unknown): RecoveryAttempt[] {
  return Array.isArray(value)
    ? value.filter((item): item is RecoveryAttempt => {
        const attempt = record(item)
        return (
          typeof attempt.callID === "string" &&
          typeof attempt.message === "string" &&
          (attempt.role === "intake" || attempt.role === "architect")
        )
      })
    : []
}
