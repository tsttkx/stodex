import fs from "fs"
import path from "path"
import { Effect, Schema } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceState } from "@/effect/instance-state"
import type { CoordinatorExecution } from "@/tool/coordinator-state"
import { outputsOverlap } from "@/tool/coordinator-workspace"
import { InstanceHttpApi } from "../runtime-api"
import type { CoordinatorState } from "../groups/coordinator"
import { Command } from "@/command"
import { BackgroundJob } from "@/background/job"

type Snapshot = Schema.Schema.Type<typeof CoordinatorState>
type RunSnapshot = Snapshot["executions"][number]

const EMPTY: Snapshot = { tasks: [], jobs: [], executions: [] }

/**
 * 按终端显示宽度截断（CJK 计 2 列）。码点迭代——按 UTF-16 码元 slice 会劈开代理对，
 * 面板渲染出 �（审查工作流实锤）。
 */
function clipDisplayWidth(text: string, maxColumns: number): string {
  let width = 0
  let out = ""
  for (const ch of text) {
    width += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1
    if (width > maxColumns) return `${out}…`
    out += ch
  }
  return out
}

/**
 * 展示用标题：architect 常把 title 直接写成任务 id（t-001），面板上「t-001 t-001」谁也看不懂
 * （真实反馈）——title 没有信息量时依次回退 label → description 截断，保证行内容是人话简介。
 */
function displayTitle(task: { id: string; title?: string; label?: string; description?: string }): string {
  const title = task.title?.trim()
  if (title && title !== task.id) return title
  const label = task.label?.trim()
  if (label && label !== task.id) return label
  const description = task.description?.trim().replace(/\s+/g, " ")
  if (description) return clipDisplayWidth(description, 60)
  return task.id
}

/**
 * 只读快照组装。硬性约束：**GET 不得产生副作用地创建协调器库**——
 * coordinator-state 的 withDatabase 会按需建库建目录，没有 coordinator.sqlite 的
 * 项目（绝大多数）必须在触库前短路返回空，否则 TUI 打开任何项目都会撒一个 .stodex。
 */
export function readCoordinatorSnapshot(
  directory: string,
  sessionID?: string,
  executionID?: string,
  history?: "include",
): Snapshot {
  if (!fs.existsSync(path.join(directory, ".stodex", "local", "coordinator.sqlite"))) return EMPTY
  // Snapshot callers are synchronous. Load the state machine only after the
  // existing no-database boundary, without changing their return contract.
  const { listCoordinatorExecutions } = require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  const execution = resolveTarget(directory, sessionID, executionID)
  const executions = (
    history === "include" && !executionID
      ? listCoordinatorExecutions(directory, sessionID)
      : activeExecutions(directory, sessionID, executionID)
  ).map(readExecutionSnapshot)
  const selected = execution
    ? (executions.find((item) => item.execution.id === execution.id) ?? readExecutionSnapshot(execution))
    : undefined
  return {
    ...(selected ?? { tasks: [], jobs: [] }),
    executions,
  }
}

function readExecutionSnapshot(execution: CoordinatorExecution): RunSnapshot {
  const {
    coordinatorExecutionFinishedAt,
    listCoordinatorDispatchActions,
    listCoordinatorJobs,
    readTaskGraph,
    readTaskRuntime,
    readCoordinatorReviewDecision,
    phaseApprovalFingerprint,
    taskBlockedReason,
    taskDispatch,
    taskPublicStatus,
  } = require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  const executionSnapshot = {
    id: execution.id,
    status: execution.status,
    ...(execution.label ? { label: execution.label } : {}),
    ...(execution.description ? { description: execution.description } : {}),
    createdAt: execution.created_at,
    finishedAt: coordinatorExecutionFinishedAt(execution),
    graphRevision: execution.graph_revision,
  }
  // 图/运行时读取失败（revision 失配等瞬时状态）→ 退化为"只有执行头、无任务明细"，
  // 不把整个快照打成空——执行存在这个事实本身就是 UI 需要的信息。
  try {
    const graph = readTaskGraph(execution)
    // Older executions kept the launch description even after requirements
    // changed. A published graph is the current scope; no description is safer
    // than presenting an obsolete goal as the accepted one.
    if (graph) executionSnapshot.description = graph.description?.trim() || undefined
    const runtime = graph ? readTaskRuntime(execution, graph) : null
    const actions = listCoordinatorDispatchActions(execution)
    // UI terminal states must be durable: heartbeat expiry alone can describe a
    // job still protected by Reactor's active registry. Reactor persists orphaning.
    const jobs = listCoordinatorJobs(execution, Infinity)
    const latestReviewers = new Map<string, typeof jobs[number]>()
    for (const job of jobs) {
      if (job.role !== "reviewer") continue
      const previous = latestReviewers.get(job.task_id)
      if (!previous || job.created_at > previous.created_at) latestReviewers.set(job.task_id, job)
    }
    const tasks = (graph?.tasks ?? []).flatMap((task) => {
      const taskRuntime = runtime?.tasks[task.id]
      if (!taskRuntime) return []
      const dispatch = taskDispatch(taskRuntime)
      const blocked = taskBlockedReason(taskRuntime)
      const phaseName = graph?.phases?.find((phase) => phase.id === task.phase)?.name
      const waitReason = (() => {
        if (["completed", "cancelled"].includes(taskRuntime.state.kind)) return
        if (blocked) return blocked
        if (dispatch?.state === "started") return
        if (execution.status === "paused") return "Workflow paused"
        if (execution.status === "pausing") return "Waiting for running agents to finish"
        if (execution.status === "cancelling" || execution.status === "cancelled") return "Workflow stopping"
        if (dispatch) {
          if (dispatch.state !== "issued") return
          return actions.some((action) => action.dispatch_key === dispatch.key && action.waiting_capacity)
            ? "Waiting for an agent slot"
            : `Waiting for ${dispatch.role} dispatch`
        }
        if (taskRuntime.state.kind === "review_ready") return "Waiting for review"
        if (taskRuntime.state.kind !== "waiting") return
        const checkpoint = graph?.phases?.find((phase) => phase.require_approval && task.phase !== undefined && phase.id < task.phase &&
          (runtime?.phases[String(phase.id)]?.approval?.approved_at === undefined ||
            runtime.phases[String(phase.id)]?.approval?.fingerprint !== phaseApprovalFingerprint(graph, runtime, phase.id)))
        if (checkpoint && graph?.tasks.filter((task) => task.phase === checkpoint.id).every((task) =>
          ["completed", "cancelled"].includes(runtime?.tasks[task.id]?.state.kind ?? ""))) return `Waiting for approval of ${checkpoint.name}`
        if (
          task.phase !== undefined &&
          graph?.tasks.some((other) => {
            if (other.phase === undefined || other.phase >= task.phase!) return false
            const state = runtime?.tasks[other.id]?.state.kind
            return state !== "completed" && state !== "cancelled"
          })
        )
          return "Waiting for the previous phase"
        if (
          (task.dependencies ?? []).some(
            (dependency) =>
              runtime?.tasks[typeof dependency === "string" ? dependency : dependency.task_id]?.state.kind !==
              "completed",
          )
        )
          return "Waiting for dependencies"
        const claimedOutputs = (graph?.tasks ?? []).flatMap((other) => {
          const state = runtime?.tasks[other.id]
          return state && taskPublicStatus(state) === "running" ? (other.outputs ?? []) : []
        })
        if (outputsOverlap(task.outputs ?? [], claimedOutputs).length) return "Waiting for shared output files"
        if (jobs.filter((job) => ["claimed", "running"].includes(job.status)).length >= execution.max_concurrency)
          return "Waiting for an agent slot"
        return "Waiting for worker dispatch"
      })()
      return [
        {
          id: task.id,
          title: displayTitle(task),
          status: taskPublicStatus(taskRuntime),
          stateKind: taskRuntime.state.kind,
          retryCount: taskRuntime.retry_count,
          reviewEscalated: taskRuntime.review_escalated === true,
          ...(task.review_mode ? { reviewMode: task.review_mode } : {}),
          ...(task.phase !== undefined ? { phase: task.phase } : {}),
          // Legacy task graphs did not validate phase names. Keep their IDs usable in the UI.
          ...(typeof phaseName === "string" && phaseName.trim() ? { phaseName: phaseName.trim() } : {}),
          dependencies: (task.dependencies ?? []).map((item) => (typeof item === "string" ? item : item.task_id)),
          ...(blocked ? { blockedReason: blocked.slice(0, 2000) } : {}),
          ...(waitReason ? { waitReason: waitReason.slice(0, 2000) } : {}),
          ...(taskRuntime.state.kind === "blocked" && taskRuntime.state.code
            ? { blockedCode: taskRuntime.state.code }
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
    return {
      execution: executionSnapshot,
      tasks,
      jobs: jobs.map((job) => {
        const task = runtime?.tasks[job.task_id]
        const result = task?.job_results?.[job.id]
        const decision = job.role === "reviewer" ? readCoordinatorReviewDecision(execution, job.id) : null
        const latestReviewer = latestReviewers.get(job.task_id)?.id === job.id
        const acceptance = job.status !== "completed" ? undefined : result ? result.accepted ? "accepted" as const : "rejected" as const
          : job.role === "reviewer" && execution.review_protocol === "structured" && !decision ? "unsubmitted" as const
          : decision?.verdict === "fail" ? "rejected" as const
          : job.role === "worker" && task?.artifact_job_id === job.id ? "accepted" as const
          : latestReviewer && task?.state.kind === "completed" && decision?.verdict === "pass" ? "accepted" as const
          : "unknown" as const
        return {
        id: job.id,
        taskID: job.task_id,
        role: job.role,
        status: job.status,
        createdAt: job.created_at,
        ...(job.started_at === undefined ? {} : { startedAt: job.started_at }),
        ...(job.finished_at === undefined ? {} : { finishedAt: job.finished_at }),
        ...(job.error ? { error: job.error } : {}),
        ...(decision ? { reviewVerdict: decision.verdict } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(result?.reason ? { acceptanceReason: result.reason } : {}),
      }}),
    }
  } catch {
    return { execution: executionSnapshot, tasks: [], jobs: [] }
  }
}

function activeExecutions(directory: string, sessionID?: string, executionID?: string): CoordinatorExecution[] {
  const { getCoordinatorExecution, listCoordinatorExecutions, COORDINATOR_UNFINISHED_STATUSES } =
    require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  if (executionID) {
    const execution = getCoordinatorExecution(directory, executionID)
    return execution && COORDINATOR_UNFINISHED_STATUSES.includes(execution.status) ? [execution] : []
  }
  return listCoordinatorExecutions(directory, sessionID).filter((execution) =>
    COORDINATOR_UNFINISHED_STATUSES.includes(execution.status),
  )
}

function latestExecution(directory: string): CoordinatorExecution | null {
  const { listCoordinatorExecutions, COORDINATOR_UNFINISHED_STATUSES } =
    require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  // listCoordinatorExecutions 按 created_at 倒序：优先最新的未结束执行，否则最新一个
  const executions = listCoordinatorExecutions(directory)
  return executions.find((item) => COORDINATOR_UNFINISHED_STATUSES.includes(item.status)) ?? executions[0] ?? null
}

/**
 * 执行实例解析：显式 executionID → 会话严格绑定 → （仅当两者都未给时）项目最新执行。
 * 给了 sessionID 就**只**认会话绑定，不再兜底项目最新执行——兜底会让项目里**任何**
 * 会话都顶着同一条流水线（真实反馈：切换多个会话依然显示同一个面板）。
 */
function resolveTarget(directory: string, sessionID?: string, executionID?: string): CoordinatorExecution | null {
  if (!fs.existsSync(path.join(directory, ".stodex", "local", "coordinator.sqlite"))) return null
  const { getCoordinatorExecution, resolveCoordinatorExecution } =
    require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  if (executionID) return getCoordinatorExecution(directory, executionID)
  if (sessionID) return resolveCoordinatorExecution(directory, sessionID)
  return latestExecution(directory)
}

type ControlOutcome = { ok: boolean; status?: string; reason?: string }

/**
 * 用户控制动作直连状态机，不经任何代理转述。
 * 该写入面供 Main 的 coordinator 工具使用；流水线 UI 本身只读，不直接澄清。
 * 后续清理（终止 job、outbox 派发）由 Reactor 收到 wake 后接手，无需在请求内等待。
 */
function runControl(
  execution: CoordinatorExecution,
  input: {
    action: string
    taskID?: string
    expectedJobID?: string
    clarification?: string
    reason?: string
    allowUnchanged?: boolean
  },
): ControlOutcome {
  const {
    cancelCoordinatorExecution,
    cancelCoordinatorTask,
    clarifyCoordinatorTask,
    pauseCoordinatorExecution,
    resumeCoordinatorExecution,
    retryCoordinatorTask,
  } = require("@/tool/coordinator-state") as typeof import("@/tool/coordinator-state")
  const taskAction = (result: { ok: boolean; state?: string; reason?: string }): ControlOutcome => ({
    ok: result.ok,
    ...(result.state ? { status: result.state } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  })
  switch (input.action) {
    case "retry_task":
      if (!input.taskID) return { ok: false, reason: "retry_task 需要 taskID" }
      return taskAction(retryCoordinatorTask(execution, input.taskID, input.clarification, input.expectedJobID))
    case "cancel_task":
      if (!input.taskID) return { ok: false, reason: "cancel_task 需要 taskID" }
      return taskAction(cancelCoordinatorTask(execution, input.taskID, input.reason, input.expectedJobID))
    case "clarify_task":
      if (!input.taskID) return { ok: false, reason: "clarify_task 需要 taskID" }
      return taskAction(clarifyCoordinatorTask(execution, input.taskID, input.clarification ?? ""))
    case "pause": {
      const result = pauseCoordinatorExecution(execution)
      return { ok: result.ok, status: result.status, ...(result.reason ? { reason: result.reason } : {}) }
    }
    case "resume": {
      const result = resumeCoordinatorExecution(execution, {
        allow_unchanged: input.allowUnchanged,
        reason: input.reason,
      })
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
  Effect.gen(function* () {
    const commands = yield* Command.Service
    const background = yield* BackgroundJob.Service
    return handlers
      .handle("save", (ctx) =>
        Effect.gen(function* () {
          const { getCoordinatorExecution } = yield* Effect.promise(() => import("@/tool/coordinator-state"))
          const directory = (yield* InstanceState.context).directory
          const execution = getCoordinatorExecution(directory, ctx.payload.runId)
          if (!execution || execution.root_session_id !== ctx.payload.sessionID)
            return { ok: false, reason: "Workflow was not found in this session" }
          const conflict = yield* commands.workflowNameConflict(ctx.payload.name)
          if (conflict) return { ok: false, reason: conflict }
          const { saveWorkflow } = yield* Effect.promise(() => import("@/dynamic-workflow/save"))
          const result = yield* Effect.tryPromise({
            try: async () => ({ ok: true, ...(await saveWorkflow(directory, { ...ctx.payload, kind: "static" })) }),
            catch: (cause) => new Error(String(cause)),
          }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, reason: error.message })))
          if (result.ok) yield* commands.refresh(ctx.payload.scope)
          return result
        }),
      )
      .handle("state", (ctx) =>
        Effect.gen(function* () {
          const directory = (yield* InstanceState.context).directory
          return yield* Effect.try({
            try: () =>
              readCoordinatorSnapshot(directory, ctx.query.sessionID, ctx.query.executionID, ctx.query.history),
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
          return yield* Effect.gen(function* () {
              const execution = yield* Effect.try({
                try: () => resolveTarget(directory, ctx.payload.sessionID, ctx.payload.executionID),
                catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
              })
              if (!execution) {
                // 拒绝理由要区分三种 null 来源，否则「会话未绑定」被报成「执行不存在」误导排查（审查实锤）
                if (ctx.payload.executionID) return { ok: false, reason: `执行实例 ${ctx.payload.executionID} 不存在` }
                if (ctx.payload.sessionID)
                  return { ok: false, reason: "该会话未绑定协调器执行——请在启动流水线的会话里操作，或改传 executionID" }
                return { ok: false, reason: "当前项目没有协调器执行实例" }
              }
              const { coordinatorSessionCanControl } = yield* Effect.promise(() => import("@/tool/coordinator-state"))
              if (ctx.payload.sessionID && !coordinatorSessionCanControl(execution, ctx.payload.sessionID))
                return { ok: false, reason: "Workflow was not found in this session" }
              if (ctx.payload.action === "cancel_execution") {
                const { stopCoordinatorExecution } = yield* Effect.promise(() => import("@/tool/coordinator-cancel"))
                return yield* stopCoordinatorExecution(execution, background, ctx.payload.reason)
              }
              return yield* Effect.try({
                try: () => runControl(execution, ctx.payload),
                catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
              })
          }).pipe(
            Effect.catch((error) => Effect.succeed({ ok: false, reason: error.message } satisfies ControlOutcome)),
          )
        }),
      )
  }),
)
