import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { InstanceState } from "@/effect/instance-state"
import { BackgroundJob } from "@/background/job"
import {
  approveCoordinatorTask,
  cancelCoordinatorExecution,
  cancelCoordinatorTask,
  pauseCoordinatorExecution,
  resolveCoordinatorExecution,
  resumeCoordinatorExecution,
  retryCoordinatorTask,
  withCoordinatorProcessLock,
  type CoordinatorControlResult,
  type CoordinatorTaskControlResult,
} from "./coordinator-state"
import { drainCoordinatorOutbox } from "./coordinator-outbox"

const ControlParams = Schema.Struct({
  action: Schema.Union([
    Schema.Literal("pause"),
    Schema.Literal("resume"),
    Schema.Literal("cancel_execution"),
    Schema.Literal("cancel_task"),
    Schema.Literal("retry_task"),
    Schema.Literal("approve_task"),
  ]).annotate({
    description:
      "pause: take effect immediately — kill in-flight workers/reviewers (uncommitted work discarded, no retry cost; " +
      "committed artifacts kept), then hold for replanning; " +
      "resume: continue a paused execution — reconciliation re-dispatches from stable states; " +
      "cancel_execution: terminate the whole execution — terminal, cannot be resumed; " +
      "cancel_task: terminate one DAG node permanently (dependents will block until the blueprint changes); " +
      "retry_task: kill the node's current dispatch and requeue it (counts as rework); " +
      "approve_task: record the USER's explicit human approval for a task sitting in awaiting_human_approval, " +
      "completing it. Only call this after presenting the review conclusion to the user and receiving their explicit " +
      "go-ahead — never on your own judgement, and never inferred from a reviewer report.",
  }),
  task_id: Schema.optional(Schema.String).annotate({
    description: "Required by cancel_task, retry_task and approve_task.",
  }),
  reason: Schema.optional(Schema.String).annotate({
    description:
      "Optional user-facing reason recorded in the execution event log. Required when resume sets allow_unchanged=true.",
  }),
  allow_unchanged: Schema.optional(Schema.Boolean).annotate({
    description:
      "Resume only: explicitly continue the same graph revision. Requires a non-empty reason; otherwise resume requires a newly published revision.",
  }),
})

type ControlMetadata = {
  status?: string
  controlEpoch?: number
  revoked?: number
  inflightJobs?: number
  taskState?: string
  killed?: number
  sessionTurnBoundary?: boolean
}

function renderTaskControlResult(action: string, taskID: string, result: CoordinatorTaskControlResult): string {
  if (!result.ok) return `控制操作 ${action}(${taskID}) 被拒绝：${result.reason}`
  if (action === "cancel_task") {
    return [
      `任务 ${taskID} 已取消（终态）${result.killed > 0 ? `，已请求终止 ${result.killed} 个在途 job` : ""}。`,
      "它不会再被自动调度；依赖它的任务将转为 blocked，直到 architect 修改蓝图（移除依赖或发布替代任务）。",
    ].join("\n")
  }
  if (action === "approve_task") {
    return [`任务 ${taskID} 已记录用户的人工批准，转为 completed。`, "其下游依赖任务现在可以被调度了。"].join("\n")
  }
  return [
    `任务 ${taskID} 已重置为 waiting（计入返工）${result.killed > 0 ? `，已请求终止 ${result.killed} 个在途 job` : ""}。`,
    "执行处于 active 时 Reactor 会自动重派；处于 paused 则等 resume 后重派。",
  ].join("\n")
}

function renderControlResult(action: string, result: CoordinatorControlResult): string {
  if (!result.ok) return `控制操作 ${action} 被拒绝：${result.reason}`
  if (action === "pause") {
    if (result.status === "paused") {
      return [
        `执行已暂停（paused，epoch ${result.control_epoch}）。已废除 ${result.revoked_dispatches} 个派发凭据，无在途 job。`,
        "现在可以派 architect 修改蓝图并用 coordinator_graph 按 revision CAS 发布；发布不会触发执行。",
        '改完后用 coordinator_control({action:"resume"}) 恢复调度。',
      ].join("\n")
    }
    return [
      `暂停即时生效（pausing，epoch ${result.control_epoch}）：已废除 ${result.revoked_dispatches} 个派发凭据，正在终止 ${result.inflight_jobs} 个在途 job。`,
      "未提交的在途工作已作废（不计返工，已提交产物保留）；job 终止确认后数秒内自动进入 paused 并通知你。",
      "pausing 通常只持续数秒，进入 paused 后再发布蓝图。",
    ].join("\n")
  }
  if (action === "resume") {
    const revision = result.resumed_revision === undefined ? "" : `，任务图 revision ${result.resumed_revision}`
    return `执行已恢复（active，epoch ${result.control_epoch}${revision}）：Reactor 将按当前任务图继续调度，旧派发凭据已全部失效。`
  }
  if (result.status === "cancelled") {
    return [
      `执行已取消（cancelled，终态，epoch ${result.control_epoch}）：废除 ${result.revoked_dispatches} 个派发，无在途 job。`,
      '该执行不可恢复。如需重新开始，用 coordinator_execution({mode:"new"}) 创建新执行实例。',
    ].join("\n")
  }
  return [
    `执行进入 cancelling（epoch ${result.control_epoch}）：已请求终止 ${result.inflight_jobs} 个在途 job，废除 ${result.revoked_dispatches} 个派发。`,
    "job 清空后自动进入 cancelled（终态）。",
  ].join("\n")
}

export const CoordinatorControlTool = Tool.define(
  "coordinator_control",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    return {
      description: [
        "Execution-level control for the coordinator: pause (immediate — kills in-flight work, keeps committed artifacts, holds for replanning),",
        "resume (continue from paused only after a new graph revision; unchanged revisions require allow_unchanged=true plus reason), cancel_execution (terminate the whole execution; terminal).",
        "All transitions are CAS-guarded in SQLite and bump the control epoch, which fences stale dispatches.",
      ].join(" "),
      parameters: ControlParams,
      execute: (params: Schema.Schema.Type<typeof ControlParams>, ctx: Tool.Context<ControlMetadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const execution = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
          if (!execution) {
            return {
              title: "coordinator_control",
              metadata: {} as ControlMetadata,
              output: "当前会话没有绑定执行实例，未执行任何控制操作。",
            }
          }
          return yield* withCoordinatorProcessLock(execution)(
            Effect.gen(function* () {
              if (
                params.action === "cancel_task" ||
                params.action === "retry_task" ||
                params.action === "approve_task"
              ) {
                if (!params.task_id) throw new Error(`${params.action} requires task_id`)
                const result =
                  params.action === "cancel_task"
                    ? cancelCoordinatorTask(execution, params.task_id, params.reason)
                    : params.action === "approve_task"
                      ? approveCoordinatorTask(execution, params.task_id, params.reason)
                      : retryCoordinatorTask(execution, params.task_id)
                if (result.ok && result.killed > 0) {
                  yield* drainCoordinatorOutbox(execution, background)
                }
                return {
                  title: `coordinator_control: ${params.action}(${params.task_id}) → ${result.ok ? result.state : "rejected"}`,
                  metadata: { taskState: result.state, killed: result.killed } as ControlMetadata,
                  output: renderTaskControlResult(params.action, params.task_id, result),
                }
              }
              const result =
                params.action === "pause"
                  ? pauseCoordinatorExecution(execution)
                  : params.action === "resume"
                    ? resumeCoordinatorExecution(execution, {
                        allow_unchanged: params.allow_unchanged,
                        reason: params.reason,
                      })
                    : cancelCoordinatorExecution(execution, params.reason)
              if ((params.action === "cancel_execution" || params.action === "pause") && result.ok) {
                yield* drainCoordinatorOutbox(execution, background)
              }
              return {
                title: `coordinator_control: ${params.action} → ${result.ok ? result.status : "rejected"}`,
                metadata: {
                  status: result.status,
                  controlEpoch: result.control_epoch,
                  revoked: result.revoked_dispatches,
                  inflightJobs: result.inflight_jobs,
                  sessionTurnBoundary: params.action === "resume" && result.ok,
                } as ControlMetadata,
                output: renderControlResult(params.action, result),
              }
            }),
          )
        }),
    } satisfies Tool.DefWithoutID<typeof ControlParams, ControlMetadata>
  }),
)
