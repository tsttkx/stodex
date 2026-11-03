import { CoordinatorDefinition, ControlParams } from "./coordinator-definition"
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { InstanceState } from "@/effect/instance-state"
import { BackgroundJob } from "@/background/job"
import {
  cancelCoordinatorExecution,
  cancelCoordinatorTask,
  clarifyCoordinatorTask,
  approveCoordinatorPhase,
  coordinatorSessionScope,
  pauseCoordinatorExecution,
  resolveCoordinatorExecution,
  resumeCoordinatorExecution,
  retryCoordinatorTask,
  withCoordinatorProcessLock,
  type CoordinatorControlResult,
  type CoordinatorTaskControlResult,
} from "./coordinator-state"
import { drainCoordinatorOutbox } from "./coordinator-outbox"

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
  if (action === "clarify_task") {
    return `任务 ${taskID} 已保存用户答复；当前状态：${result.state}。仅等待用户输入的阻塞会解除，其他门禁仍然有效。`
  }
  return [
    `任务 ${taskID} 已重置为 waiting（自动重试次数已重置）${result.killed > 0 ? `，已请求终止 ${result.killed} 个在途 job` : ""}。`,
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
      ...CoordinatorDefinition.Control,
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
          const planning = params.action === "resume" ? coordinatorSessionScope(instance.directory, ctx.sessionID) : null
          const initialPlanningResume =
            execution.last_resumed_revision === 0 &&
            planning?.execution_id === execution.id &&
            planning.role === "coordinator"
          return yield* withCoordinatorProcessLock(execution)(
            Effect.gen(function* () {
              if (params.action === "approve_phase") {
                if (!Number.isSafeInteger(params.phase_id) || !Number.isSafeInteger(params.graph_revision)) throw new Error("approve_phase requires phase_id and graph_revision")
                const result = approveCoordinatorPhase(execution, params.phase_id!, params.graph_revision!)
                return {
                  title: `coordinator_control: approve_phase → ${result.ok ? "approved" : "rejected"}`,
                  metadata: {} as ControlMetadata,
                  output: result.ok ? `阶段 ${params.phase_id} 已确认，后续调度将继续；原有验收门禁保持有效。` : `阶段确认被拒绝：${result.reason}`,
                }
              }
              if (params.action === "cancel_task" || params.action === "retry_task" || params.action === "clarify_task") {
                if (!params.task_id) throw new Error(`${params.action} requires task_id`)
                const result =
                  params.action === "cancel_task"
                    ? cancelCoordinatorTask(execution, params.task_id, params.reason)
                    : params.action === "clarify_task"
                      ? clarifyCoordinatorTask(execution, params.task_id, params.clarification ?? "")
                      : retryCoordinatorTask(execution, params.task_id, params.clarification)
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
                          notify_main_started: initialPlanningResume,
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
