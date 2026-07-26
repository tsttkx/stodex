import fs from "fs"
import path from "path"
import { Effect, Schema } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as InstanceState from "@/effect/instance-state"
import {
  approveCoordinatorTask,
  cancelCoordinatorExecution,
  cancelCoordinatorTask,
  clarifyCoordinatorTask,
  COORDINATOR_UNFINISHED_STATUSES,
  getCoordinatorExecution,
  listCoordinatorExecutions,
  listCoordinatorJobs,
  pauseCoordinatorExecution,
  readTaskGraph,
  readTaskRuntime,
  resolveCoordinatorExecution,
  resumeCoordinatorExecution,
  retryCoordinatorTask,
  taskBlockedReason,
  taskDispatch,
  taskPublicStatus,
  type CoordinatorExecution,
} from "@/tool/coordinator-state"
import { InstanceHttpApi } from "../api"
import type { CoordinatorState } from "../groups/coordinator"

type Snapshot = Schema.Schema.Type<typeof CoordinatorState>

const EMPTY: Snapshot = { tasks: [], jobs: [] }

/**
 * 只读快照组装。硬性约束：**GET 不得产生副作用地创建协调器库**——
 * coordinator-state 的 withDatabase 会按需建库建目录，没有 coordinator.sqlite 的
 * 项目（绝大多数）必须在触库前短路返回空，否则 TUI 打开任何项目都会撒一个 .stodex。
 */
function readCoordinatorSnapshot(directory: string, sessionID?: string, executionID?: string): Snapshot {
  const execution = resolveTarget(directory, sessionID, executionID)
  if (!execution) return EMPTY
  const executionSnapshot = {
    id: execution.id,
    status: execution.status,
    ...(execution.label ? { label: execution.label } : {}),
    createdAt: execution.created_at,
    graphRevision: execution.graph_revision,
  }
  // 图/运行时读取失败（revision 失配等瞬时状态）→ 退化为"只有执行头、无任务明细"，
  // 不把整个快照打成空——执行存在这个事实本身就是 UI 需要的信息。
  try {
    const graph = readTaskGraph(execution)
    const runtime = graph ? readTaskRuntime(execution, graph) : null
    const tasks = (graph?.tasks ?? []).flatMap((task) => {
      const taskRuntime = runtime?.tasks[task.id]
      if (!taskRuntime) return []
      const dispatch = taskDispatch(taskRuntime)
      const blocked = taskBlockedReason(taskRuntime)
      return [
        {
          id: task.id,
          title: task.title,
          status: taskPublicStatus(taskRuntime),
          stateKind: taskRuntime.state.kind,
          retryCount: taskRuntime.retry_count,
          reviewEscalated: taskRuntime.review_escalated === true,
          ...(task.review_mode ? { reviewMode: task.review_mode } : {}),
          ...(task.phase !== undefined ? { phase: task.phase } : {}),
          dependencies: (task.dependencies ?? []).map((item) => (typeof item === "string" ? item : item.task_id)),
          ...(blocked ? { blockedReason: blocked.slice(0, 500) } : {}),
          ...(taskRuntime.state.kind === "awaiting_human_approval"
            ? { awaitingSince: taskRuntime.state.since, reviewReport: taskRuntime.state.review_report.slice(0, 2000) }
            : {}),
          ...(dispatch
            ? {
                dispatchRole: dispatch.role,
                dispatchSince: dispatch.started_at ?? dispatch.claimed_at ?? dispatch.issued_at,
              }
            : {}),
        },
      ]
    })
    const jobs = listCoordinatorJobs(execution)
      .filter((job) => job.status === "claimed" || job.status === "running")
      .map((job) => ({
        id: job.id,
        taskID: job.task_id,
        role: job.role,
        status: job.status,
        ...(job.started_at === undefined ? {} : { startedAt: job.started_at }),
      }))
    return { execution: executionSnapshot, tasks, jobs }
  } catch {
    return { execution: executionSnapshot, tasks: [], jobs: [] }
  }
}

function latestExecution(directory: string): CoordinatorExecution | null {
  // listCoordinatorExecutions 按 created_at 倒序：优先最新的未结束执行，否则最新一个
  const executions = listCoordinatorExecutions(directory)
  return executions.find((item) => COORDINATOR_UNFINISHED_STATUSES.includes(item.status)) ?? executions[0] ?? null
}

/** 与快照相同的执行实例解析：显式 executionID → 会话绑定 → 项目最新未结束执行。 */
function resolveTarget(directory: string, sessionID?: string, executionID?: string): CoordinatorExecution | null {
  if (!fs.existsSync(path.join(directory, ".stodex", "local", "coordinator.sqlite"))) return null
  return (
    (executionID ? getCoordinatorExecution(directory, executionID) : null) ??
    (sessionID ? resolveCoordinatorExecution(directory, sessionID) : null) ??
    latestExecution(directory)
  )
}

type ControlOutcome = { ok: boolean; status?: string; reason?: string }

/**
 * 用户控制动作直连状态机——不经任何代理转述。这是「人工放行是状态机约束」的 UI 兑现：
 * 批准/澄清由用户在界面上直接落库，Main 只会在下一轮 status 里看到结果。
 * 后续清理（终止 job、outbox 派发）由 Reactor 收到 wake 后接手，无需在请求内等待。
 */
function runControl(
  execution: CoordinatorExecution,
  input: { action: string; taskID?: string; clarification?: string; reason?: string },
): ControlOutcome {
  const taskAction = (result: { ok: boolean; state?: string; reason?: string }): ControlOutcome => ({
    ok: result.ok,
    ...(result.state ? { status: result.state } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  })
  switch (input.action) {
    case "approve_task":
      if (!input.taskID) return { ok: false, reason: "approve_task 需要 taskID" }
      return taskAction(approveCoordinatorTask(execution, input.taskID, input.reason))
    case "retry_task":
      if (!input.taskID) return { ok: false, reason: "retry_task 需要 taskID" }
      return taskAction(retryCoordinatorTask(execution, input.taskID))
    case "cancel_task":
      if (!input.taskID) return { ok: false, reason: "cancel_task 需要 taskID" }
      return taskAction(cancelCoordinatorTask(execution, input.taskID, input.reason))
    case "clarify_task":
      if (!input.taskID) return { ok: false, reason: "clarify_task 需要 taskID" }
      return taskAction(clarifyCoordinatorTask(execution, input.taskID, input.clarification ?? ""))
    case "pause": {
      const result = pauseCoordinatorExecution(execution)
      return { ok: result.ok, status: result.status, ...(result.reason ? { reason: result.reason } : {}) }
    }
    case "resume": {
      const result = resumeCoordinatorExecution(execution)
      return { ok: result.ok, status: result.status, ...(result.reason ? { reason: result.reason } : {}) }
    }
    case "cancel_execution": {
      const result = cancelCoordinatorExecution(execution, input.reason)
      return { ok: result.ok, status: result.status, ...(result.reason ? { reason: result.reason } : {}) }
    }
    default:
      return { ok: false, reason: `未知动作 ${input.action}` }
  }
}

export const coordinatorHandlers = HttpApiBuilder.group(InstanceHttpApi, "coordinator", (handlers) =>
  handlers
    .handle("state", (ctx) =>
      Effect.gen(function* () {
        const directory = (yield* InstanceState.context).directory
        return yield* Effect.try({
          try: () => readCoordinatorSnapshot(directory, ctx.query.sessionID, ctx.query.executionID),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("coordinator state snapshot failed", { directory, error: error.message }).pipe(
              Effect.as(EMPTY),
            ),
          ),
        )
      }),
    )
    .handle("control", (ctx) =>
      Effect.gen(function* () {
        const directory = (yield* InstanceState.context).directory
        return yield* Effect.try({
          try: (): ControlOutcome => {
            const execution = resolveTarget(directory, ctx.payload.sessionID, ctx.payload.executionID)
            if (!execution) return { ok: false, reason: "当前项目没有协调器执行实例" }
            return runControl(execution, ctx.payload)
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, reason: error.message } satisfies ControlOutcome)))
      }),
    ),
)
