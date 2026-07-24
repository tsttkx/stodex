import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { BackgroundJob } from "@/background/job"
import { loadDomainProfile, getModeGate, isValidVerificationMode, type VerificationMode } from "./domain-profile"
import {
  captureOutputBaseline,
  expandOutputs,
  outputsChangedSinceBaseline,
  outputsOverlap,
  verifyDeclaredOutputs,
} from "./coordinator-workspace"
import {
  hasSuccessfulExecution,
  readToolExecutions,
  verificationCoversOutputs,
  SHELL_TOOLS,
  WEB_TOOLS,
} from "./coordinator-evidence"
import {
  commitTaskArtifact,
  attachCoordinatorExecution,
  clearPhaseDispatch,
  coordinatorReactorLeaseOwner,
  createCoordinatorExecution,
  finishCoordinatorJob,
  getCoordinatorExecution,
  heartbeatCoordinatorJob,
  issuePhaseDispatch,
  issueTaskDispatch,
  importLegacyCoordinatorExecution,
  listCoordinatorExecutions,
  listCoordinatorDispatchActions,
  listCoordinatorJobs,
  observePhaseDispatch,
  observeTaskDispatch,
  parkTaskForQuiesce,
  pauseCoordinatorExecution,
  phaseDispatch,
  publishTaskGraph,
  readTaskGraph,
  readTaskGraphSnapshot,
  readCoordinatorAttempt,
  readCoordinatorEvents,
  readTaskRuntime,
  releaseCoordinatorLease,
  resolveCoordinatorExecution,
  runtimeGraphConflicts,
  setPhaseFailed,
  setPhaseSatisfied,
  setTaskBlocked,
  setTaskAwaitingApproval,
  setTaskCompleted,
  setTaskWaiting,
  stripLegacyRuntime,
  taskBlockedReason,
  taskDispatch,
  taskSpecHash,
  taskArtifactRevision,
  taskPublicStatus,
  taskGraphPath,
  useCoordinatorExecution,
  validateTaskGraph,
  writeTaskRuntime,
  writeTaskGraph,
  withCoordinatorLock,
  withCoordinatorProcessLock,
  type PublicTaskStatus,
  type TaskGraph,
  type TaskGraphTask,
  type TaskRuntime,
  type CoordinatorExecution,
  type CoordinatorEventInput,
  type CoordinatorDispatchAction,
  type CoordinatorJob,
  type CoordinatorOutboxInput,
} from "./coordinator-state"
import { drainCoordinatorOutbox } from "./coordinator-outbox"
import { InstanceState } from "@/effect/instance-state"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import { ulid } from "ulid"
import { MessageID } from "@/session/schema"

// Static artifacts live under one execution directory. SQLite is the runtime authority and cross-process fence.

const ExecutionParams = Schema.Struct({
  mode: Schema.optional(
    Schema.Union([
      Schema.Literal("ensure"),
      Schema.Literal("new"),
      Schema.Literal("list"),
      Schema.Literal("use"),
      Schema.Literal("attach"),
      Schema.Literal("import_legacy"),
    ]),
  ).annotate({ description: "ensure/new create clean executions; import_legacy is the only legacy copy path." }),
  execution_id: Schema.optional(Schema.String).annotate({ description: "Required by mode=use or mode=attach." }),
  allow_parallel: Schema.optional(Schema.Boolean).annotate({
    description: "Explicitly allow mode=new while the current execution is still active.",
  }),
  label: Schema.optional(Schema.String).annotate({
    description: "Optional human-readable goal label. It is metadata, not an identity or path.",
  }),
})

type ExecutionMetadata = { executionID?: string; directory?: string; created?: boolean }

export const CoordinatorExecutionTool = Tool.define(
  "coordinator_execution",
  Effect.succeed({
    description:
      "Create or resolve the isolated coordinator execution bound to this session. Call before intake, architect, or scheduler.",
    parameters: ExecutionParams,
    execute: (params: Schema.Schema.Type<typeof ExecutionParams>, ctx: Tool.Context<ExecutionMetadata>) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const mode = params.mode ?? "ensure"
        const current = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
        if (mode === "list") {
          const executions = listCoordinatorExecutions(instance.directory)
          return {
            title: "coordinator_execution: list",
            metadata: (current
              ? { executionID: current.id, directory: current.directory, created: false }
              : { created: false }) as ExecutionMetadata,
            output:
              executions.length === 0
                ? "当前会话没有执行历史。"
                : executions
                    .map(
                      (item) =>
                        `${item.id === current?.id ? "*" : "-"} ${item.id} [${item.status}] ${new Date(item.created_at).toISOString()}${item.label ? ` ${item.label}` : ""}`,
                    )
                    .join("\n"),
          }
        }
        if (mode === "use") {
          if (!params.execution_id) throw new Error("mode=use requires execution_id")
          const execution = useCoordinatorExecution(instance.directory, ctx.sessionID, params.execution_id)
          return {
            title: `coordinator_execution: ${execution.id}`,
            metadata: {
              executionID: execution.id,
              directory: execution.directory,
              created: false,
            } as ExecutionMetadata,
            output: [`执行实例：${execution.id}`, `产物根目录：${execution.directory}`, "状态：已恢复历史绑定"].join(
              "\n",
            ),
          }
        }
        if (mode === "attach") {
          if (!params.execution_id) throw new Error("mode=attach requires execution_id")
          const execution = attachCoordinatorExecution(instance.directory, ctx.sessionID, params.execution_id)
          return {
            title: `coordinator_execution: ${execution.id}`,
            metadata: {
              executionID: execution.id,
              directory: execution.directory,
              created: false,
            } as ExecutionMetadata,
            output: [
              `执行实例：${execution.id}`,
              `产物根目录：${execution.directory}`,
              "状态：已由当前会话显式接管",
            ].join("\n"),
          }
        }
        if (mode === "import_legacy") {
          const execution = importLegacyCoordinatorExecution({
            project_directory: instance.directory,
            session_id: ctx.sessionID,
            label: params.label,
            allow_parallel: params.allow_parallel,
            start_paused: true,
          })
          return {
            title: `coordinator_execution: ${execution.id}`,
            metadata: { executionID: execution.id, directory: execution.directory, created: true } as ExecutionMetadata,
            output: [
              `执行实例：${execution.id}`,
              `产物根目录：${execution.directory}`,
              "状态：已显式导入 .stodex/shared；该 legacy 来源不能重复导入",
              '执行初始为 paused（硬确认门闸）：用户确认后用 coordinator_control({action:"resume"}) 启动调度。',
            ].join("\n"),
          }
        }
        const execution = createCoordinatorExecution({
          project_directory: instance.directory,
          session_id: ctx.sessionID,
          mode,
          label: params.label,
          allow_parallel: params.allow_parallel,
          start_paused: true,
        })
        const created = !current || current.id !== execution.id
        return {
          title: `coordinator_execution: ${execution.id}`,
          metadata: {
            executionID: execution.id,
            directory: execution.directory,
            created,
          } as ExecutionMetadata,
          output: [
            `执行实例：${execution.id}`,
            `产物根目录：${execution.directory}`,
            `状态：${created ? "已创建并绑定当前会话" : "沿用当前会话绑定"}`,
            ...(created
              ? [
                  "执行初始为 paused（硬确认门闸）：规划与蓝图发布都不会触发执行，" +
                    '用户确认蓝图后用 coordinator_control({action:"resume"}) 启动调度。',
                ]
              : []),
          ].join("\n"),
        }
      }),
  } satisfies Tool.DefWithoutID<typeof ExecutionParams, ExecutionMetadata>),
)

const GraphParams = Schema.Struct({
  source: Schema.optional(Schema.String).annotate({
    description: "Task graph JSON inside the project or current execution plan. Omit to inspect revision.",
  }),
  expected_revision: Schema.optional(Schema.Number).annotate({
    description: "Required with source. The publish fails if another graph revision won the race.",
  }),
})

type GraphMetadata = { revision?: number; graphHash?: string }

export const CoordinatorGraphTool = Tool.define(
  "coordinator_graph",
  Effect.succeed({
    description:
      "Inspect or atomically publish the current execution task graph. Publishing validates the graph and uses revision CAS before waking the programmatic Reactor.",
    parameters: GraphParams,
    execute: (params: Schema.Schema.Type<typeof GraphParams>, ctx: Tool.Context<GraphMetadata>) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const execution = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
        if (!execution) throw new Error("Current session has no coordinator execution")
        const current = readTaskGraphSnapshot(execution)
        if (!params.source) {
          return {
            title: `coordinator_graph: ${execution.id}`,
            metadata: {
              revision: current?.revision ?? 0,
              ...(current?.graph_hash ? { graphHash: current.graph_hash } : {}),
            },
            output: [
              `execution_id: ${execution.id}`,
              `revision: ${current?.revision ?? 0}`,
              `canonical_path: ${taskGraphPath(execution)}`,
            ].join("\n"),
          }
        }
        if (params.expected_revision === undefined) throw new Error("Graph publish requires expected_revision")
        const source = fs.realpathSync(path.resolve(params.source))
        const projectDirectory = fs.realpathSync(execution.project_directory)
        const executionDirectory = fs.realpathSync(execution.directory)
        const projectRelative = path.relative(projectDirectory, source)
        const executionRelative = path.relative(path.join(projectDirectory, ".stodex", "executions"), source)
        const planRelative = path.relative(path.join(executionDirectory, "plan"), source)
        const outsideProject = projectRelative.startsWith("..") || path.isAbsolute(projectRelative)
        const anotherExecution =
          !executionRelative.startsWith("..") &&
          !path.isAbsolute(executionRelative) &&
          (planRelative.startsWith("..") || path.isAbsolute(planRelative))
        if (outsideProject || anotherExecution) {
          throw new Error("Graph source must be inside the project and cannot read another execution")
        }
        const graph = JSON.parse(fs.readFileSync(source, "utf-8")) as TaskGraph
        const published = publishTaskGraph(execution, graph, params.expected_revision, "user")
        return {
          title: `coordinator_graph: revision ${published.revision}`,
          metadata: { revision: published.revision, graphHash: published.graph_hash },
          output: [
            `execution_id: ${execution.id}`,
            `revision: ${published.revision}`,
            `graph_hash: ${published.graph_hash}`,
            `canonical_path: ${taskGraphPath(execution)}`,
            execution.status === "paused"
              ? '执行处于 paused：发布不会触发执行。用户确认后由 Main 调 coordinator_control({action:"resume"}) 启动调度。'
              : "执行处于 active：Reactor 已收到 durable wake，将立即调度；无需派 Scheduler。",
          ].join("\n"),
        }
      }),
  } satisfies Tool.DefWithoutID<typeof GraphParams, GraphMetadata>),
)

// --- coordinator_listen ---

const ListenParams = Schema.Struct({
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description:
      "Max wait budget in ms before returning (default 3600000 = 60 min). Timing out is NOT a failure — call listen again to keep waiting.",
  }),
})

type ListenMetadata = {
  completedCount?: number
  runningCount?: number
}

export const CoordinatorListenTool = Tool.define(
  "coordinator_listen",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service

    return {
      description: [
        "Wake-up call: waits until any in-flight dispatch (tracked by dispatch keys in task-graph.json) finishes, then tells you to call coordinator_tick.",
        "Results are NOT carried here — coordinator_tick reads them directly from the job registry by dispatch key.",
        "Timing out just means tasks are still running; call listen again. Never treat a timeout as failure.",
      ].join(" "),
      parameters: ListenParams,
      execute: (params: Schema.Schema.Type<typeof ListenParams>, ctx: Tool.Context<ListenMetadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const worktree = instance.directory
          const deadline = params.timeout_ms ?? 3_600_000
          const start = Date.now()
          const execution = resolveCoordinatorExecution(worktree, ctx.sessionID)
          if (!execution) {
            return {
              title: "coordinator_listen",
              metadata: { completedCount: 0, runningCount: 0 },
              output: "当前会话没有绑定执行实例。先由 Main 调用 coordinator_execution，再发布任务图。",
            }
          }
          return yield* Effect.gen(function* () {
            while (true) {
              const graph = readTaskGraph(execution)
              const runtime = graph ? readTaskRuntime(execution, graph) : undefined
              const dispatches: Array<{ key: string; job_id?: string }> = []
              graph?.tasks.forEach((task) => {
                const dispatch = runtime ? taskDispatch(runtime.tasks[task.id]) : undefined
                if (dispatch) dispatches.push(dispatch)
              })
              graph?.phases?.forEach((phase) => {
                const dispatch = runtime ? phaseDispatch(runtime.phases[String(phase.id)]) : undefined
                if (dispatch) dispatches.push(dispatch)
              })

              if (dispatches.length === 0) {
                return {
                  title: "coordinator_listen",
                  metadata: { completedCount: 0, runningCount: 0 },
                  output: "任务图上没有在途派发凭据。调用 coordinator_tick 对账/派发。",
                }
              }

              const jobs = observedCoordinatorJobs(execution, yield* background.list())
              const matchKey = (j: { id?: string; title?: string; metadata?: Record<string, unknown> }) =>
                dispatches.find((dispatch) => matchesDispatch(j, dispatch.key, dispatch.job_id))
              const matched = jobs.filter((j) => matchKey(j))
              const finished = matched.filter((j) => j.status !== "running")
              const running = matched.filter((j) => j.status === "running")

              if (finished.length > 0) {
                return {
                  title: "coordinator_listen",
                  metadata: { completedCount: finished.length, runningCount: running.length },
                  output: [
                    `## ${finished.length} 个在途任务已结束`,
                    ...finished.map((j) => `- ${j.title ?? j.id} — ${j.status}`),
                    running.length > 0 ? `仍在运行 ${running.length} 个。` : "",
                    "**立即调用 coordinator_tick 对账**（结果由 tick 直接从注册表读取，无需转抄）。",
                  ].join("\n"),
                }
              }

              if (running.length === 0) {
                return {
                  title: "coordinator_listen",
                  metadata: { completedCount: 0, runningCount: 0 },
                  output: `有 ${dispatches.length} 个在途凭据但 durable job 表查无对应 job。调用 coordinator_tick 对账；它会按凭据宽限期等待或恢复。`,
                }
              }

              const remaining = deadline - (Date.now() - start)
              if (remaining <= 0) {
                return {
                  title: "coordinator_listen",
                  metadata: { completedCount: 0, runningCount: running.length },
                  output: `等待 ${Math.round(deadline / 60_000)} 分钟后仍无任务完成，${running.length} 个仍在运行。**这不是失败**——慢（排队/长生成）不等于异常；再次调用 coordinator_listen 继续等待，需要了解进展用 coordinator_status。禁止重派或将其标记为 failed。`,
                }
              }

              yield* Effect.sleep(Math.min(remaining, 1_000))
            }
          })
        }),
    } satisfies Tool.DefWithoutID<typeof ListenParams, ListenMetadata>
  }),
)

// --- coordinator_status ---

const StatusParams = Schema.Struct({})

type StatusMetadata = {
  total?: number
  running?: number
  completed?: number
  errors?: number
}

export const CoordinatorStatusTool = Tool.define(
  "coordinator_status",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service

    return {
      description:
        "Progress overview for this session's isolated execution: static task graph, authoritative SQLite runtime, and matching live jobs.",
      parameters: StatusParams,
      execute: (_params: Schema.Schema.Type<typeof StatusParams>, ctx: Tool.Context<StatusMetadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const worktree = instance.directory
          const lines: string[] = []
          const execution = resolveCoordinatorExecution(worktree, ctx.sessionID)
          if (!execution) {
            return {
              title: "coordinator_status",
              metadata: { total: 0, running: 0, completed: 0, errors: 0 },
              output: "当前会话没有绑定执行实例。先调用 coordinator_execution。",
            }
          }
          const jobs = observedCoordinatorJobs(execution, yield* background.list()).filter(
            (job) =>
              job.metadata?.coordinator_execution === execution.id &&
              typeof job.metadata?.coordinator_dispatch === "string",
          )
          const statusLabel: Record<string, string> = {
            active: "active（调度中）",
            pausing: "pausing（静默中：等在途任务收尾，勿发布蓝图）",
            paused: "paused（已暂停：可改蓝图，resume 恢复）",
            cancelling: "cancelling（取消中：等在途 job 终止）",
            cancelled: "cancelled（已取消，终态）",
            completed: "completed（已完成）",
          }
          lines.push(
            `## 执行实例 ${execution.id}`,
            `执行状态：${statusLabel[execution.status] ?? execution.status}（control epoch ${execution.control_epoch}）`,
            `产物目录：${execution.directory}`,
            "",
          )

          const graph = readTaskGraph(execution)
          const runtime = graph ? readTaskRuntime(execution, graph) : undefined
          const tasks =
            graph?.tasks
              .map((task) => ({ ...task, runtime: runtime?.tasks[task.id] }))
              .filter((task): task is TaskGraphTask & { runtime: TaskRuntime } => task.runtime !== undefined) ?? []
          const waitingCapacity = new Set(
            listCoordinatorDispatchActions(execution)
              .filter((action) => action.waiting_capacity)
              .map((action) => action.dispatch_key),
          )
          if (graph?.tasks?.length) {
            const icon: Record<string, string> = {
              completed: "✅",
              running: "▶️",
              pending: "⏳",
              pending_review: "🔍",
              blocked: "⛔",
              cancelled: "🚫",
              awaiting_approval: "🖐",
            }
            const count = (status: PublicTaskStatus) =>
              tasks.filter((task) => taskPublicStatus(task.runtime) === status).length
            lines.push(
              `## 任务运行进度（task-runtime）：完成 ${count("completed")}/${graph.tasks.length} · 运行 ${count("running")} · 等待模型 ${waitingCapacity.size} · 审查中 ${count("pending_review")} · 待调度 ${count("pending")} · 阻塞 ${count("blocked")}${count("awaiting_approval") > 0 ? ` · 待人工批准 ${count("awaiting_approval")}` : ""}${count("cancelled") > 0 ? ` · 已取消 ${count("cancelled")}` : ""}`,
            )
            if (count("awaiting_approval") > 0) {
              lines.push(
                `> 🖐 有 ${count("awaiting_approval")} 个任务审查已通过、等待**人工批准**：把审查结论呈现给用户，用户明确同意后调用 ` +
                  `coordinator_control({action:"approve_task", task_id:"..."})。代理不得代替用户批准。`,
              )
            }
            for (const task of tasks) {
              const status = taskPublicStatus(task.runtime)
              const dispatch = taskDispatch(task.runtime)
              lines.push(
                `- ${icon[status] ?? "❓"} ${task.id} — ${task.title}（${waitingCapacity.has(dispatch?.key ?? "") ? "waiting_capacity" : task.runtime.state.kind}${task.runtime.retry_count ? `，返工 ${task.runtime.retry_count} 次` : ""}${dispatch ? `，在途凭据 ${dispatch.key}` : ""}${taskBlockedReason(task.runtime) ? `，原因：${taskBlockedReason(task.runtime)?.slice(0, 160).replace(/\n/g, " ")}` : ""}）`,
              )
            }
            lines.push("")
          } else {
            lines.push("（无任务图：尚未规划，或不在项目目录）", "")
          }

          if (jobs.length > 0) {
            lines.push(`## 后台任务 (${jobs.length})`)
            for (const job of jobs) {
              const elapsed = job.started_at ? Math.round((Date.now() - job.started_at) / 1000) : 0
              lines.push(`- **${job.title ?? job.id}** — ${job.status} (${elapsed}s)`)
              if (job.status === "error" && job.error) lines.push(`  错误: ${job.error.slice(0, 200)}`)
              // 按需进度（Claude Code 语义：无自动报警，判断"慢还是卡"看这里的输出尾部）
              if (job.status === "running") {
                const tail = (job.output ?? "")
                  .slice(-400)
                  .trim()
                  .replace(/\s*\n\s*/g, " ⏎ ")
                lines.push(`  最近输出尾部：${tail || "（尚无输出）"}`)
              }
            }
          } else {
            lines.push("## 后台任务：无")
          }

          // 调度引擎报错可见化：静默停摆是最坏的故障形态，最近的 tick 异常必须直接呈现给 Main
          const tickError = readCoordinatorEvents(execution)
            .filter((event) => event.type === "tick_error")
            .at(-1)
          if (tickError && Date.now() - tickError.created_at < 15 * 60_000) {
            const detail = (() => {
              try {
                return String((JSON.parse(String(tickError.payload)) as { error?: string }).error ?? tickError.payload)
              } catch {
                return String(tickError.payload)
              }
            })()
            lines.push("")
            lines.push(`## 🛑 调度引擎最近一次 tick 报错（${new Date(tickError.created_at).toISOString()}）`)
            lines.push(detail.slice(0, 400))
            lines.push("任务长期停滞多半源于此。请把该错误如实报给用户，不要盲目 cancel 或重派。")
          }

          // 收工判据（代码推导，非模型判断）：宣布"完成"的唯一依据；paused/cancelled 单列，不与完成混淆
          const runningJobsCount = jobs.filter((j) => j.status === "running").length
          const unfinished = tasks.filter((task) => {
            const status = taskPublicStatus(task.runtime)
            return status !== "completed" && status !== "cancelled"
          })
          lines.push("")
          if (execution.status === "cancelled") {
            lines.push("## 🚫 执行已取消（终态）：不是完成。向用户说明已按要求终止，产物目录仅供查阅。")
          } else if (execution.status === "paused" || execution.status === "pausing") {
            lines.push(
              `## ⏸ 执行${execution.status === "paused" ? "已暂停" : "正在静默"}：不得宣布完成。改蓝图后用 coordinator_control({action:"resume"}) 恢复。`,
            )
          } else if (execution.status === "cancelling") {
            lines.push("## 🚫 执行取消中：等 Reactor 终止全部在途 job 后进入 cancelled。")
          } else if (unfinished.length === 0 && runningJobsCount === 0) {
            lines.push("## ✅ 可以收工：任务图无未完成项，且无运行中的后台任务。")
          } else {
            lines.push("## ⛔ 不得宣布完成")
            if (unfinished.length > 0) {
              lines.push(
                `- 任务图未完成：${unfinished.map((task) => `${task.id}(${task.runtime.state.kind})`).join("、")}`,
              )
            }
            if (runningJobsCount > 0) lines.push(`- 仍有 ${runningJobsCount} 个后台任务在运行`)
            lines.push("Reactor 会自动续跑；需要观察时调用 coordinator_status，或向用户如实汇报「仍在进行中」。")
          }

          return {
            title: "coordinator_status",
            metadata: {
              total: jobs.length,
              running: jobs.filter((j) => j.status === "running").length,
              completed: jobs.filter((j) => j.status === "completed").length,
              errors: jobs.filter((j) => j.status === "error").length,
            },
            output: lines.join("\n"),
          }
        }),
    } satisfies Tool.DefWithoutID<typeof StatusParams, StatusMetadata>
  }),
)

// coordinator_save_state / coordinator_load_state are obsolete; SQLite is the runtime authority.

// --- coordinator_tick ---

/**
 * 派发凭据（tool_use_id 的等价物）：tick 每次派发发号 `<task_id>#<seq>`，
 * task 原子领取凭据并写入 durable job metadata；结果只按结构化 execution/dispatch/job 身份摄入。
 */
type ScheduledTask = TaskGraphTask & { runtime: TaskRuntime }

/** 派发在途宽限期：凭据存在但注册表查无 job 且未超期 → 视为 scheduler 正在执行派发，不重发。 */
const DISPATCH_GRACE_MS = 300_000

type ObservedCoordinatorJob = {
  id: string
  title?: string
  status: "running" | "completed" | "error" | "cancelled"
  started_at: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

function observedCoordinatorJobs(
  execution: CoordinatorExecution,
  local: ObservedCoordinatorJob[],
): ObservedCoordinatorJob[] {
  const localByID = new Map(local.map((job) => [job.id, job]))
  const durable = listCoordinatorJobs(execution).map((job): ObservedCoordinatorJob => {
    const localJob = localByID.get(job.id)
    const status =
      job.status === "claimed" || job.status === "running"
        ? "running"
        : job.status === "orphaned" || job.status === "superseded"
          ? "error"
          : job.status
    return {
      id: job.id,
      title: localJob?.title,
      status,
      started_at: job.started_at ?? job.created_at,
      ...(job.output === undefined ? {} : { output: job.output }),
      ...(job.error === undefined
        ? job.status === "orphaned" || job.status === "superseded"
          ? { error: `Coordinator job ${job.status}` }
          : {}
        : { error: job.error }),
      metadata: {
        ...localJob?.metadata,
        coordinator_execution: job.execution_id,
        coordinator_dispatch: job.dispatch_key,
        coordinator_task: job.task_id,
        coordinator_role: job.role,
        coordinator_job_status: job.status,
        ...(job.artifact_revision ? { coordinator_artifact_revision: job.artifact_revision } : {}),
      },
    }
  })
  const durableIDs = new Set(durable.map((job) => job.id))
  return [...durable, ...local.filter((job) => !durableIDs.has(job.id))]
}

function matchesDispatch(job: { id?: string; metadata?: Record<string, unknown> }, key: string, jobID?: string) {
  if (jobID && job.id !== jobID) return false
  return job.metadata?.coordinator_dispatch === key
}

function belongsToTask(job: { metadata?: Record<string, unknown> }, taskID: string) {
  return job.metadata?.coordinator_task === taskID
}

/** worker/reviewer 固定的 blocked 输出格式（见 worker.txt）：「状态：blocked」独占一行才算，正文提及不误判。 */
function parseBlockedSignal(text: string): boolean {
  return /^\s*状态[:：]\s*blocked\b/im.test(text)
}

function getDependencyIds(task: TaskGraphTask): string[] {
  if (!task.dependencies) return []
  return task.dependencies.map((d) => (typeof d === "string" ? d : d.task_id))
}

/**
 * 任务图归一化（对弱模型容错）：字段别名转换、缺失字段补齐、非法值清除。
 * 返回修复清单；修复后的图会写回磁盘（自愈），并在 tick 输出中如实报告。
 */
function normalizeTaskGraph(graph: TaskGraph): string[] {
  const fixes: string[] = []
  const raw = graph.tasks as Array<
    TaskGraphTask & { task_id?: string; worker_type?: string; params?: unknown; instruction?: string }
  >
  raw.forEach((t, i) => {
    if (!t.id && t.task_id) {
      t.id = t.task_id
      fixes.push(`${t.id}: 字段名 task_id → id`)
    }
    if (!t.id) {
      t.id = `t-${String(i + 1).padStart(3, "0")}`
      fixes.push(`${t.id}: 缺 id，已生成`)
    }
    if (!t.type && t.worker_type) {
      t.type = t.worker_type
      fixes.push(`${t.id}: 字段名 worker_type → type`)
    }
    if (!t.title) {
      t.title = t.id
      fixes.push(`${t.id}: 缺 title，已用 id 代替`)
    }
    if (!t.description && t.params) {
      t.description = JSON.stringify(t.params, null, 2)
      fixes.push(`${t.id}: params → description（应直接写 description 文本）`)
    }
    if (t.verification_mode !== undefined && !isValidVerificationMode(t.verification_mode)) {
      fixes.push(`${t.id}: verification_mode「${t.verification_mode}」不在五枚举内，已清除（按 human_judgment 兜底）`)
      t.verification_mode = undefined
    }
    if (t.approval_mode !== undefined && t.approval_mode !== "automatic" && t.approval_mode !== "human") {
      fixes.push(`${t.id}: approval_mode「${t.approval_mode}」非法，已清除（按 automatic 兜底）`)
      t.approval_mode = undefined
    }
  })
  return fixes
}

// --- 降级检测（领域无关，留在调度器）---

const FALLBACK_STRONG_CN = ["先硬编码", "先跑通", "先回退", "先跳过", "暂时绕过"]
const FALLBACK_STRONG_EN = [
  "hardcode first",
  "hard-code for now",
  "get it working first",
  "make it run first",
  "rollback first",
  "revert first",
  "skip for now",
  "skip it for now",
  "bypass temporarily",
]
const FALLBACK_SOFT_CN = ["先这样", "以后再改", "以后补上", "兜底方案", "临时方案"]
const FALLBACK_SOFT_EN = [
  "for now",
  "just do this",
  "temporary solution",
  "fix later",
  "change later",
  "add later",
  "implement later",
  "workaround",
  "fallback solution",
  "stopgap",
]
const COMPLETION_MARKERS = [
  "任务完成",
  "已完成",
  "状态.*completed",
  "(?:completed|finished|done)\\s*$",
  "审查结论.*PASS",
  "无严重问题",
]
const TODO_FALLBACK_PATTERN = /TODO.*(?:以后|later|补|implement|fix|refactor|设计|design)/i

function detectStrongFallback(text: string): string[] {
  const lower = text.toLowerCase()
  const found: string[] = []
  for (const kw of FALLBACK_STRONG_CN) if (text.includes(kw)) found.push(kw)
  for (const kw of FALLBACK_STRONG_EN) if (lower.includes(kw)) found.push(kw)
  return found
}

function detectContextualFallback(text: string): string[] {
  const lower = text.toLowerCase()
  const hits: string[] = []
  const hasCompletion = COMPLETION_MARKERS.some((m) => new RegExp(m, "i").test(text))
  if (!hasCompletion) return []
  for (const kw of FALLBACK_SOFT_CN) if (text.includes(kw)) hits.push(kw)
  for (const kw of FALLBACK_SOFT_EN) if (lower.includes(kw)) hits.push(kw)
  return hits.filter((kw) => {
    const kwIdx = lower.indexOf(kw)
    if (kwIdx === -1) return false
    return COMPLETION_MARKERS.some((m) => {
      const match = new RegExp(m, "i").exec(text)
      if (!match) return false
      return Math.abs(kwIdx - match.index) < 300
    })
  })
}

function detectFallbackKeywords(text: string): string[] {
  const found = [...detectStrongFallback(text), ...detectContextualFallback(text)]
  if (TODO_FALLBACK_PATTERN.test(text)) found.push("TODO (降级标记)")
  return found
}

// --- 流程层：产出/审查/证据门禁（领域无关，运行时按 verification_mode + domain 数据组装）---

interface EvidenceGateResult {
  ok: boolean
  reworkPrompt?: string
  reason?: string
}

interface ReviewGateResult {
  ok: boolean
  reReviewPrompt?: string
  reason?: string
}

/** 每任务一格的产物目录（文件是唯一事实源，消息只传摘要+引用）。 */
function artifactDir(executionDir: string, taskId: string): string {
  // 去 attempt 化：每任务一份工作区（evidence/scratch/manifest/reviews），返工就地覆盖，
  // 不再有 attempts/<attempt-001> 嵌套。
  return path.join(executionDir, "artifacts", taskId)
}

function taskArtifactDir(executionDir: string, task: ScheduledTask) {
  return artifactDir(executionDir, task.id)
}

function buildWorkerPrompt(
  task: ScheduledTask,
  worktree: string,
  executionDir: string,
  taskMap: Map<string, ScheduledTask>,
): string {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 生产任务：${task.title}`)
  lines.push(`资产类型：${task.type}`)
  lines.push(`验证方式：${gate.label}（${mode}）`)
  if (task.domain_ref) {
    lines.push(
      `领域：${domain?.display_name ?? task.domain_ref}${domain ? "" : "（⚠️ 未找到该领域知识库，按通用流程生产）"}`,
    )
  }
  lines.push("")
  if (task.description) {
    lines.push("### 说明")
    lines.push(task.description)
    lines.push("")
  }
  if (task.runtime.clarification) {
    lines.push("### 用户澄清（必须据此生产；此前因缺此信息而 blocked）")
    lines.push(task.runtime.clarification)
    lines.push("")
  }
  const depIds = getDependencyIds(task)
  if (depIds.length > 0) {
    lines.push("### 上游产物（先用 read 读取，再生产）")
    lines.push("上游交付物就在**项目真实路径**上，直接 read 这些文件：")
    for (const dependencyID of depIds) {
      const dependency = taskMap.get(dependencyID)
      // 去沙箱化后交付物在项目真实路径（dependency.outputs），不在执行实例 artifact 目录——
      // 后者现在只放 evidence/scratch/manifest。列真实产物文件，让 worker 读得到上游。
      const depOutputs = dependency?.outputs ?? []
      if (depOutputs.length > 0) {
        lines.push(`- ${dependencyID}：`)
        for (const out of depOutputs) lines.push(`    - ${path.join(worktree, out)}`)
      } else {
        // 依赖不产出项目文件（纯分析/调研）：其证据在执行实例内，指过去供参考
        lines.push(`- ${dependencyID}（无项目产物，参考其验证证据）：${path.join(artifactDir(executionDir, dependencyID), "evidence")}`)
      }
    }
    lines.push("")
  }
  if (task.acceptance_criteria?.length) {
    lines.push("### 验收标准")
    for (const c of task.acceptance_criteria) lines.push(`- ${c}`)
    lines.push("")
  }
  if (domain?.production_checklist?.length) {
    lines.push("### 本领域生产要点（知识库注入）")
    for (const c of domain.production_checklist) lines.push(`- ${c}`)
    lines.push("")
  }
  lines.push("### 产物落盘（必须，缺失会被退回）")
  const dir = taskArtifactDir(executionDir, task)
  const evidence = path.join(dir, "evidence")
  const scratch = path.join(dir, "scratch")
  ;[evidence, scratch].forEach((directory) => fs.mkdirSync(directory, { recursive: true }))
  const declared = task.outputs ?? []
  if (declared.length > 0) {
    lines.push("- **正式交付物直接写到项目里的这些路径**（就是最终位置，不要另找地方放）：")
    for (const out of declared) lines.push(`    - ${path.join(worktree, out)}`)
    lines.push("  完成时系统会逐条核验这些文件是否真的存在；缺任何一个都会被退回返工。")
  } else {
    lines.push("- 本任务声明不产出项目文件（outputs 为空）：不要往项目里写交付物。")
  }
  lines.push(`- 验证证据写入：${path.join(evidence, "evidence.md")}（运行输出 / 独立求解 / 来源核对等）`)
  lines.push(`- 临时脚本和中间文件只写入：${scratch}（不算交付物，成功后自动清理）`)
  lines.push(
    "- 最终回复**只给**：摘要 + 产物文件清单 + 证据摘录 + 状态（completed/failed/blocked），不要把全文粘进回复。",
  )
  lines.push("")
  lines.push("### 完成证据要求")
  lines.push(`- 本任务按「${gate.label}」验证：${gate.reworkHint}`)
  if (domain?.evidence_spec?.required?.length) {
    lines.push(`- 必需证据：${domain.evidence_spec.required.join("、")}（写入 evidence/evidence.md）`)
  }
  lines.push("")
  lines.push("### 通用要求")
  lines.push("- 满足上述验收标准与本领域生产要点；提供对应验证方式的证据。")
  lines.push("- 禁止「先这样 / 以后再改 / 临时方案」等降级措辞。")
  return lines.join("\n")
}

function buildReviewPrompt(
  task: ScheduledTask,
  worktree: string,
  executionDir: string,
  workerResultRef: string,
): string {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 审查：${task.title}`)
  lines.push(`验证方式：${gate.label}（${mode}）`)
  if (task.description) {
    lines.push("")
    lines.push("### 任务说明（当前规格）")
    lines.push(task.description.slice(0, 2000))
  }
  if (task.outputs?.length) {
    lines.push(`本任务声明的产出（项目内路径）：${task.outputs.join("、")}`)
  }
  lines.push("")
  lines.push("### 产物位置（唯一事实源，用 read 工具逐文件核查）")
  lines.push("交付物就在**项目真实路径**上——可以直接 import / 运行 / pytest 做实质验证：")
  for (const out of task.outputs ?? []) lines.push(`- ${path.join(worktree, out)}`)
  lines.push(`验证证据：${path.join(taskArtifactDir(executionDir, task), "evidence")}`)
  lines.push("注意：不要改动这些交付文件——改了其哈希会对不上提交清单，你的审查会被判无效作废。")
  lines.push("")
  lines.push("### Worker 结果摘要（仅供参考，以产物文件为准）")
  lines.push(workerResultRef.slice(0, 3000))
  lines.push("")
  lines.push("### 通用审查（逐项核对）")
  if (task.acceptance_criteria?.length) {
    lines.push("一、逐条核对验收标准：")
    for (const c of task.acceptance_criteria) lines.push(`   - ${c}`)
  } else {
    lines.push("一、核对是否满足任务说明与约束。")
  }
  lines.push(`二、按验证方式复核：${gate.reworkHint}`)
  lines.push("三、检查是否有降级/糊弄措辞；产出是否与任务声称的目标一致。")
  if (domain?.review_checklist?.length) {
    lines.push("")
    lines.push("### 本领域专项检查（知识库注入，逐条核对）")
    for (const c of domain.review_checklist) lines.push(`- ${c}`)
  }
  if (domain?.review_report_must_include?.length) {
    lines.push("")
    lines.push(`### 审查报告必须包含（本领域要求）：${domain.review_report_must_include.join("、")}`)
  }
  if (gate.requiresHuman) {
    lines.push("")
    lines.push("⚠️ human_judgment：给出审查意见后必须标注「需人工最终确认」，不得直接判定终审通过。")
  }
  lines.push("")
  lines.push("### 报告提交")
  lines.push("交付物在项目真实路径上，可直接 import/运行/pytest 验证；验证证据与提交清单在执行实例内。")
  lines.push("调度引擎会把当前 dispatch/job 身份与报告一起写入独立 reviews 目录。")
  lines.push("")
  lines.push("### 结论")
  lines.push("单独一行写「审查结论：PASS」或「审查结论：FAIL」（二选一，不得写成「PASS / FAIL」）")
  return lines.join("\n")
}

/**
 * 主流三分法（Claude Code 语义）：按「谁能解决它」分类 job 终错。
 * - transient：系统自愈类（限流/过载/瞬时网络）——自动调节，不算任务失败、不扣重试预算；
 * - fatal：只有人能解决（没钱/凭据失效/模型下线）——重试一万次也不会好，且会波及后续所有任务，
 *   必须立即暂停整个执行并给人可执行动作；
 * - task：任务级失败（产出不合格/工具用错）——带失败履历返工，扣预算。
 * 只对 job 的**错误文本**（provider/工具报错）分类，不碰 worker 的正常输出。
 */
type JobErrorClass = "transient" | "fatal" | "task"

export function classifyJobError(text: string): JobErrorClass {
  const t = text.toLowerCase()
  if (
    /insufficient[_ ]quota|quota exceeded|exceeded your current quota|billing|credit balance|insufficient balance|payment required|余额不足|欠费/.test(
      t,
    ) ||
    /invalid api key|incorrect api key|invalid x-api-key|authentication[_ ]error|api key.{0,20}(invalid|expired|revoked)/.test(
      t,
    ) ||
    /model.{0,40}(not found|does not exist|not_found|decommissioned|no longer available)/.test(t)
  ) {
    return "fatal"
  }
  if (
    /rate.?limit|too many requests|overloaded|internal server error|service unavailable|bad gateway|econnreset|etimedout|econnrefused|fetch failed|socket hang up|network error|connection (reset|closed|refused)/.test(
      t,
    )
  ) {
    return "transient"
  }
  return "task"
}

/** 致命错误 → 人话动作指引（由 Main 原文呈现给用户；blocked 理由即操作手册）。 */
function fatalErrorAdvice(text: string): string {
  const t = text.toLowerCase()
  const money = /quota|billing|balance|payment|余额|欠费/.test(t)
  const auth = /key|auth/.test(t)
  const what = money ? "API 余额/配额不足" : auth ? "API 凭据无效或过期" : "模型不可用（不存在或已下线）"
  const actions = money
    ? "(a) 充值后 coordinator_control({action:\"resume\"}) 恢复，再 coordinator_control({action:\"retry_task\"}) 重派本任务；(b) 用 /models 换其他模型后同上；(c) coordinator_control({action:\"cancel_execution\"}) 放弃。"
    : auth
      ? "(a) /connect 重新认证后 resume + retry_task；(b) /models 换模型后同上；(c) cancel_execution 放弃。"
      : "(a) /models 换可用模型后 resume + retry_task；(b) cancel_execution 放弃。"
  return [
    `致命错误（重试无用）：${what}。已暂停整个执行——继续派发只会让每个任务撞同一堵墙。`,
    `错误原文：${text.slice(0, 300)}`,
    `人工处理选项（由 Main 原文呈现给用户选择）：${actions}`,
  ].join("\n")
}

/**
 * 是否需要人工放行——**只认显式声明**，绝不从 verification_mode 推导。
 *
 * 曾让 verification_mode === "human_judgment" 隐含要求人工批准（"保留其原本意图"），
 * 但那条规则有两处致命问题：
 * ① human_judgment 同时是 `verification_mode ?? "human_judgment"` 的兜底默认值，
 *    architect 漏标或标错的任务全落在这里 → 等于"忘了标注就要人逐个点头"，流水线卡死；
 * ② 从 verification_mode 推导 approval，等于根本没把两个轴拆开，只是给同一件事加了第二种说法。
 * approval 是独立的轴：要人工放行就显式写 approval_mode:"human"，由 architect 为高风险/
 * 不可逆动作主动声明。
 */
function requiresHumanApproval(task: ScheduledTask): boolean {
  return task.approval_mode === "human"
}

/** 记一笔跨轮失败履历（最近 5 条）。必须在构建返工提示词**之前**调用，本次失败才会进上文。 */
function recordTaskFailure(task: ScheduledTask, kind: string, detail: string) {
  const history = (task.runtime.failure_history ??= [])
  history.push({ at: Date.now(), kind, detail: detail.slice(0, 500) })
  if (history.length > 5) history.splice(0, history.length - 5)
}

/**
 * 失败上文 + 强制转向指令。注入所有返工类提示词：新 worker 是全新上下文，
 * 没有这段就会失忆重撞同一堵墙（原样重跑同一条超时命令直到预算耗尽）。
 */
function failureGuidance(task: ScheduledTask): string {
  const history = task.runtime.failure_history ?? []
  if (history.length === 0) return ""
  return [
    "### 已失败的尝试（禁止原样重复）",
    ...history.map((f) => `- [${f.kind}] ${f.detail}`),
    "",
    "### 本轮硬性要求（转向）",
    "- 上述做法已被证伪，**禁止原样重复**同一命令/同一方法。",
    "- 要么**换方法**（断点续传 wget -c / curl -C -、换下载源、显式加大命令 timeout、调整实现方案），并在回复开头写明「本轮改变：…」；",
    "- 要么判断没有可行替代、或需要外部条件（网络、凭据、人工提供文件），**立即报 blocked**（单独一行「状态：blocked」），写清需要人工做什么。",
    "- 禁止把重试预算耗在同一条已证伪的路上。",
  ].join("\n")
}

function buildReworkPrompt(task: ScheduledTask, errorInfo: string): string {
  const guidance = failureGuidance(task)
  return [
    `## 返工：${task.title}`,
    "",
    "### 上一轮问题",
    errorInfo.slice(0, 2000),
    "",
    ...(guidance ? [guidance, ""] : []),
    "### 要求",
    "1. 逐条修正，不得用「先这样/以后再改/临时方案」等降级措辞蒙混。",
    "2. 重新提供对应验证方式的证据。",
    "3. 直接在项目声明路径上就地覆盖上一次的产物，完整写入本次修正版。",
    `4. 本次为第 ${task.runtime.retry_count + 1} 次返工，剩余 ${(task.constraints?.retry_budget ?? 3) - task.runtime.retry_count - 1} 次机会。`,
  ].join("\n")
}

function checkWorkerEvidence(
  task: ScheduledTask,
  outputText: string,
  worktree: string,
  executionDir: string,
): EvidenceGateResult {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  // Gate B0: 证据落盘门禁。交付物本身由 Gate A（verifyDeclaredOutputs）在项目里核验，
  // 这里只管"验证证据有没有写下来"——证据留在执行实例内，不污染用户项目。
  const dir = taskArtifactDir(executionDir, task)
  let evidenceFiles: string[] = []
  try {
    evidenceFiles = artifactFiles(path.join(dir, "evidence"))
  } catch {
    /* 目录不存在 */
  }
  if (evidenceFiles.length === 0) {
    return {
      ok: false,
      reason: "缺验证证据",
      reworkPrompt: [
        `## 补验证证据：${task.title}`,
        `证据目录不存在或为空：${path.join(dir, "evidence")}`,
        "交付物写项目内声明路径；**验证证据**（运行输出/独立复核/来源核对）必须写入上面的 evidence 目录。",
      ].join("\n"),
    }
  }
  // 证据信号检测：消息摘要 + evidence.md 一起参与（避免 2000 字截断误伤）
  let evidenceText = outputText
  try {
    evidenceText +=
      "\n" +
      fs.readFileSync(
        fs.existsSync(path.join(dir, "evidence", "evidence.md"))
          ? path.join(dir, "evidence", "evidence.md")
          : path.join(dir, "evidence.md"),
        "utf-8",
      )
  } catch {
    /* 无 evidence.md，仅按消息文本判 */
  }
  // Gate B1：**运行时事实**门禁。上面那些都是在读代理自己写的文字；这里读的是运行时
  // 记录的工具调用（命令原文、退出码、时间戳），代理伪造不了没发起过的调用。
  // 只对"该靠执行来验证"的模式生效；事实核查类认 fetch/search，人工判定类无工具证据可采。
  const toolExecutions = readToolExecutions(executionDir, task.id, "worker")
  if (toolExecutions.length > 0) {
    if (mode === "executable_check" || mode === "reproducible_process" || mode === "behavioral_trace") {
      const coverage = verificationCoversOutputs(toolExecutions, {
        worktree,
        outputs: task.outputs ?? [],
        verifiers: task.constraints?.verifiers,
      })
      if (!coverage.ok) {
        return {
          ok: false,
          reason: `执行证据未覆盖产物（${coverage.reason ?? "原因未记录"}）`,
          reworkPrompt: [
            `## 补执行验证：${task.title}`,
            coverage.reason ?? "没有覆盖本任务产物的成功执行记录。",
            "请**真的运行一遍**来验证本任务的产物（跑测试、执行脚本、编译等），命令要覆盖到声明的产出文件。",
            "系统读取的是运行时记录的工具调用与退出码，不是你写在 evidence.md 里的描述——只写文字不算。",
          ].join("\n"),
        }
      }
    } else if (mode === "factual_verification" && !hasSuccessfulExecution(toolExecutions, WEB_TOOLS)) {
      return {
        ok: false,
        reason: "事实核查类任务没有任何成功的资料查询记录",
        reworkPrompt: [
          `## 补事实核查证据：${task.title}`,
          "本任务按【事实核查】验证，但会话里没有任何成功的 fetch/search 调用记录。",
          "请真的去查权威来源核对，而不是仅凭记忆陈述。系统读的是运行时调用记录，写「据权威来源」不算。",
        ].join("\n"),
      }
    }
  }
  // 未声明证据信号的模式（human_judgment）：模式层没有可自动判定的信号，视为该层无要求——
  // 但**不再豁免整个证据门禁**。此前这里对 requiresHuman 直接 return ok，而 human_judgment
  // 又是 `verification_mode ?? "human_judgment"` 的默认兜底，等于「architect 没分类的任务」
  // 拿到全系统最宽松的处理：不查领域必需证据、也没有真正的人工批准（后者见 approval 状态改造）。
  const hasModeEvidence = gate.evidenceSignals.length === 0 || gate.evidenceSignals.some((re) => re.test(evidenceText))
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const missingDomain = (domain?.evidence_spec?.required ?? []).filter((e) => !evidenceText.includes(e))
  if (!hasModeEvidence || missingDomain.length > 0) {
    const parts: string[] = [`## 补充证据：${task.title}`]
    if (!hasModeEvidence) parts.push(gate.reworkHint)
    if (missingDomain.length > 0) parts.push(`缺少领域必需证据：${missingDomain.join("、")}`)
    parts.push(`证据写入 ${path.join(dir, "evidence", "evidence.md")}，回复中附摘录。`)
    return {
      ok: false,
      reason: !hasModeEvidence ? `缺少${gate.label}证据` : "缺少领域必需证据",
      reworkPrompt: parts.join("\n"),
    }
  }
  return { ok: true }
}

/**
 * 解析审查结论。模板回显「PASS / FAIL」不算结论（负向前瞻排除）；
 * 两词并存或都缺 → null（无效报告，退回重审）。
 */
function parseReviewVerdict(text: string): "PASS" | "FAIL" | null {
  const m = text.match(
    /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:审查结论|review\s+verdict|verdict)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__|`)?(PASS|FAIL)(?:\*\*|__|`)?\s*[。.!！]?\s*$/im,
  )
  if (m) return m[1].toUpperCase() as "PASS" | "FAIL"
  const hasPass = /\bPASS\b/i.test(text)
  const hasFail = /\bFAIL\b/i.test(text)
  if (hasFail && !hasPass) return "FAIL"
  if (hasPass && !hasFail) return "PASS"
  return null
}

function checkReviewReport(
  task: ScheduledTask,
  reportText: string,
  worktree: string,
  execution: CoordinatorExecution,
  verdict: "PASS" | "FAIL",
): ReviewGateResult {
  const artifact = verifyArtifactManifest(task, execution, worktree)
  if (!artifact.ok) return { ok: false, reason: artifact.reason }
  // G3：独立探测门禁。reviewer 的价值在于**自己动手验一遍**（写小测试跑、或重新查源），
  // 而不是读一遍代码写句 PASS。这里读它自己会话的工具调用记录来核实。
  // 只在判 PASS 时要求——FAIL 不需要探测证据（发现问题本就可能靠阅读）。
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  if (verdict === "PASS") {
    const probes = readToolExecutions(execution.directory, task.id, "reviewer")
    const needsShellProbe =
      mode === "executable_check" || mode === "reproducible_process" || mode === "behavioral_trace"
    const needsWebProbe = mode === "factual_verification"
    if (probes.length > 0 && (needsShellProbe || needsWebProbe)) {
      const tools = needsWebProbe ? WEB_TOOLS : SHELL_TOOLS
      if (!hasSuccessfulExecution(probes, tools)) {
        return {
          ok: false,
          reason: needsWebProbe ? "审查未做独立查证（无成功的 fetch/search 记录）" : "审查未做独立验证（无成功的命令执行记录）",
          reReviewPrompt: [
            `## 重审（缺独立验证）：${task.title}`,
            needsWebProbe
              ? "上一次审查判了 PASS，但会话里没有任何成功的资料查询记录——只凭阅读下结论不足以放行。"
              : "上一次审查判了 PASS，但会话里没有任何成功的命令执行记录——只读代码不足以放行。",
            needsWebProbe
              ? "请**自己去核对权威来源**（fetch/search），再给结论。"
              : "请**自己写小测试或直接运行产物**来实证（import 它、跑它、pytest 它），再给结论。",
            "系统读取的是运行时记录的工具调用，不是审查报告里的描述。",
          ].join("\n"),
        }
      }
    }
  }
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const required = domain?.review_report_must_include ?? []
  const missing = required.filter((m) => !reportText.includes(m))
  if (verdict === "PASS" && missing.length > 0) {
    return {
      ok: false,
      reason: `审查报告缺少本领域要求项：${missing.join("、")}`,
      reReviewPrompt: [
        `## 重审（报告不合格）：${task.title}`,
        `上一次审查缺少本领域要求的内容：${missing.join("、")}。`,
        "请补齐后重新审查，并给出明确的 PASS / FAIL 结论。",
      ].join("\n"),
    }
  }
  return { ok: true }
}

/**
 * 提交清单：记录本次尝试交付的**项目内真实文件**及其哈希。
 * 产物本体就在项目里（直接工作区），清单只是留在执行实例里的审计凭据。
 */
function prepareArtifactCommit(
  task: ScheduledTask,
  jobID: string,
  executionDir: string,
  worktree: string,
): Extract<CoordinatorOutboxInput, { kind: "publish_file" }> {
  if (!jobID) throw new Error(`Task ${task.id} has no active worker job to commit`)
  const directory = taskArtifactDir(executionDir, task)
  fs.mkdirSync(directory, { recursive: true })
  const files = expandOutputs(worktree, task.outputs ?? [])
  const manifest = path.join(directory, "attempt-manifest.json")
  const staged = path.join(directory, `.attempt-manifest.${ulid().toLowerCase()}.staged`)
  const content = JSON.stringify(
    {
      // v4：files[].path 语义改为**相对项目根**（v3 时相对 attempt 目录）
      schema_version: 4,
      task_id: task.id,
      attempt: taskArtifactRevision(task.runtime),
      worker_job_id: jobID,
      committed_at: new Date().toISOString(),
      files: files.map((rel) => {
        const absolute = path.join(worktree, rel)
        return {
          path: rel,
          size: fs.statSync(absolute).size,
          sha256: createHash("sha256").update(fs.readFileSync(absolute)).digest("hex"),
        }
      }),
    },
    null,
    2,
  )
  fs.writeFileSync(staged, content, "utf-8")
  commitTaskArtifact(task.runtime, jobID)
  return {
    kind: "publish_file",
    source: staged,
    target: manifest,
    expected_sha256: createHash("sha256").update(content).digest("hex"),
    task_id: task.id,
    artifact_revision: taskArtifactRevision(task.runtime),
    commit_artifact: true,
  }
}

function verifyArtifactManifest(
  task: ScheduledTask,
  execution: CoordinatorExecution,
  worktree: string,
): EvidenceGateResult {
  const directory = taskArtifactDir(execution.directory, task)
  const manifestPath = path.join(directory, "attempt-manifest.json")
  const revision = taskArtifactRevision(task.runtime)
  if (!revision) return { ok: false, reason: "当前任务没有已提交 attempt revision" }
  const committed = readCoordinatorAttempt(execution, task.id, revision)
  if (committed?.status !== "committed" || !committed.manifest_sha256) {
    return { ok: false, reason: "SQLite 中没有已发布的 attempt manifest 凭据" }
  }
  const manifestHash = fs.existsSync(manifestPath)
    ? createHash("sha256").update(fs.readFileSync(manifestPath)).digest("hex")
    : undefined
  // 去沙箱化后没有投影，"投影把交付物哈希写进 manifest_sha256"这种污染不可能再发生，
  // 因此不再需要事后修复逻辑——直接比对即可。
  if (manifestHash !== committed.manifest_sha256) {
    return { ok: false, reason: "attempt-manifest.json 在发布后发生变化" }
  }
  let manifest: {
    schema_version?: number
    task_id?: string
    attempt?: string
    worker_job_id?: string
    files?: Array<{ path?: string; size?: number; sha256?: string }>
  }
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"))
  } catch {
    return { ok: false, reason: `缺少或无法解析提交清单：${manifestPath}` }
  }
  if (
    ![2, 3, 4].includes(manifest.schema_version ?? 0) ||
    manifest.task_id !== task.id ||
    manifest.attempt !== taskArtifactRevision(task.runtime) ||
    manifest.worker_job_id !== task.runtime.artifact_job_id ||
    !Array.isArray(manifest.files)
  ) {
    return { ok: false, reason: "attempt-manifest.json 身份与当前已提交 attempt 不一致" }
  }
  // 直接工作区：清单里的 path 是**项目内相对路径**，逐个比对内容是否仍与提交时一致。
  // 不再做"目录文件集合相等"校验——产物就在项目里，项目当然还有无数别的文件；
  // 这一改也顺带消灭了旧模型里"跑测试生成缓存 → 集合对不上 → 合格审查被判作废"的顽疾。
  const project = path.resolve(worktree)
  const invalid = manifest.files.find((entry) => {
    if (typeof entry.path !== "string" || typeof entry.size !== "number" || typeof entry.sha256 !== "string")
      return true
    const file = path.resolve(project, entry.path)
    if (!file.startsWith(project + path.sep) || !fs.existsSync(file)) return true
    return (
      fs.statSync(file).size !== entry.size ||
      createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== entry.sha256
    )
  })
  if (invalid) return { ok: false, reason: `交付文件在提交后被改动：${invalid.path ?? "未知文件"}` }
  return { ok: true }
}

function prepareReviewReport(
  task: ScheduledTask,
  report: string,
  dispatchKey: string,
  jobID: string,
  executionDir: string,
): Extract<CoordinatorOutboxInput, { kind: "publish_file" }> {
  const directory = path.join(executionDir, "artifacts", task.id, "reviews")
  fs.mkdirSync(directory, { recursive: true })
  const identity = createHash("sha256").update(`${dispatchKey}\0${jobID}`).digest("hex").slice(0, 24)
  const target = path.join(directory, `${identity}.json`)
  const source = path.join(directory, `.${identity}.${ulid().toLowerCase()}.staged`)
  const content = JSON.stringify(
    {
      schema_version: 1,
      execution_id: dispatchKey.split("/")[0],
      task_id: task.id,
      artifact_revision: taskArtifactRevision(task.runtime),
      dispatch_key: dispatchKey,
      reviewer_job_id: jobID,
      created_at: new Date().toISOString(),
      report,
    },
    null,
    2,
  )
  fs.writeFileSync(source, content, "utf-8")
  return {
    kind: "publish_file",
    source,
    target,
    expected_sha256: createHash("sha256").update(content).digest("hex"),
  }
}


/** 递归列出目录下的文件。去沙箱化后仅用于判断 evidence/ 是否有落盘（交付物已移到项目真实路径）。 */
function artifactFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const target = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) return []
      if (entry.isDirectory()) return artifactFiles(target)
      return entry.isFile() ? [target] : []
    })
    .toSorted()
}

const TickParams = Schema.Struct({
  resume: Schema.optional(Schema.String).annotate({
    description:
      'JSON array of user clarifications to unblock tasks (HITL resume): [{"task_id":"t-001","clarification":"用户答复原文"}]',
  }),
  import_from: Schema.optional(Schema.String).annotate({
    description:
      "Absolute path to a task-graph JSON located elsewhere; it will be imported into the current execution's isolated plan directory before scheduling.",
  }),
  execution_id: Schema.optional(Schema.String).annotate({
    description: "Internal Reactor target; ignored for model-issued calls.",
  }),
})

export type TickMetadata = {
  actions?: number
  readyTasks?: number
  transitions?: number
  escalations?: number
  stalled?: boolean
  resumed?: number
}

export interface CoordinatorTickInput {
  readonly resume?: string
  readonly import_from?: string
}

export interface CoordinatorTickResult {
  readonly title: string
  readonly metadata: TickMetadata
  readonly output: string
}

export function runCoordinatorTick(
  execution: CoordinatorExecution,
  params: CoordinatorTickInput,
  background: BackgroundJob.Interface,
  leaseOwner: string,
) {
  const worktree = execution.project_directory
  const executionDir = execution.directory
  return withCoordinatorLock(
    execution,
    leaseOwner,
  )((lease) =>
    Effect.gen(function* () {
      yield* drainCoordinatorOutbox(execution, background)
      // 调度模式由数据库内的最新执行状态决定，不信任传入对象的旧状态：
      // active → 正常签发；其余（pausing/paused/cancelling/…）→ quiesce，只对账在途结果、不产生任何新派发。
      const control = getCoordinatorExecution(worktree, execution.id)
      if (control) {
        execution.status = control.status
        execution.control_epoch = control.control_epoch
        execution.graph_revision = control.graph_revision
        if (control.graph_hash) execution.graph_hash = control.graph_hash
      }
      const mode: "active" | "quiesce" = control?.status === "active" ? "active" : "quiesce"
      // 导入外部任务图（替代 agent 手动搬文件）：读取 → 写入规范路径，随后走正常流程（含归一化）
      let importNote = ""
      if (params.import_from) {
        try {
          const imported = JSON.parse(fs.readFileSync(params.import_from, "utf-8")) as TaskGraph
          if (!Array.isArray(imported?.tasks) || imported.tasks.length === 0) {
            return {
              title: "coordinator_tick",
              metadata: {} as TickMetadata,
              output: `导入失败：${params.import_from} 中没有 tasks 数组或为空。`,
            }
          }
          writeTaskGraph(execution, imported)
          importNote = `已从 ${params.import_from} 导入任务图到规范路径。`
        } catch (e) {
          return {
            title: "coordinator_tick",
            metadata: {} as TickMetadata,
            output: `导入失败：无法读取/解析 ${params.import_from}：${String(e).slice(0, 300)}`,
          }
        }
      }

      const graph = readTaskGraph(execution)
      // 记住本轮 tick 基于的蓝图 revision：末尾投影回写按它做 CAS，防止覆盖 tick 期间用户发布的新蓝图
      const graphRevisionAtStart = execution.graph_revision
      if (!graph || !graph.tasks?.length) {
        const tgPath = taskGraphPath(execution)
        let detail: string
        if (!fs.existsSync(tgPath)) {
          detail = `文件不存在。coordinator 使用的项目目录(worktree)=${worktree}。若此目录不是你的项目，说明 dev 启动目录不对（用 bun run dev "<项目目录>"）。`
        } else {
          try {
            const j = JSON.parse(fs.readFileSync(tgPath, "utf-8"))
            detail = `文件已读取，但 tasks 为空或缺失（tasks=${Array.isArray(j.tasks) ? j.tasks.length + " 项" : "无 tasks 数组"}）。检查 task-graph.json 顶层是否有 "tasks" 数组。`
          } catch (e) {
            detail = `文件存在但 JSON 解析失败：${String(e).slice(0, 200)}`
          }
        }
        return {
          title: "coordinator_tick",
          metadata: {} as TickMetadata,
          output: `coordinator_tick 无法调度。\n期望位置：${tgPath}\n诊断：${detail}`,
        }
      }

      // 先用"发布时的原样图"配对 runtime（完整性哈希校验必须在归一化之前——归一化会就地改写图，
      // 之后再算哈希必然与发布哈希失配，调度器会被自己的清洗动作永久卡死。归一化修正由 tick 末尾 CAS 回写自愈）
      const runtime = readTaskRuntime(execution, graph)
      const runtimeConflicts = runtimeGraphConflicts(graph, runtime)
      if (runtimeConflicts.length > 0) {
        return {
          title: "coordinator_tick: runtime conflict",
          metadata: {} as TickMetadata,
          output: ["静态任务图与运行状态冲突：", ...runtimeConflicts.map((error) => `- ${error}`)].join("\n"),
        }
      }
      const schemaFixes = normalizeTaskGraph(graph)
      const graphErrors = validateTaskGraph(graph)
      if (graphErrors.length > 0) {
        return {
          title: "coordinator_tick: invalid task graph",
          metadata: {} as TickMetadata,
          output: ["任务图无法调度：", ...graphErrors.map((error) => `- ${error}`)].join("\n"),
        }
      }
      schemaFixes.push(...stripLegacyRuntime(graph))
      const tasks: ScheduledTask[] = graph.tasks.map((task) => ({
        ...task,
        runtime: runtime.tasks[task.id],
      }))
      const taskMap = new Map(tasks.map((task) => [task.id, task]))
      const actions: CoordinatorDispatchAction[] = listCoordinatorDispatchActions(execution)
      const durableActionKeys = new Set(actions.map((action) => action.dispatch_key))
      const escalations: Array<{ task_id: string; title: string; detail: string }> = []
      const events: CoordinatorEventInput[] = []
      const outbox: CoordinatorOutboxInput[] = []

      // Phase 0: HITL resume —— 用户澄清后解冻 blocked 任务（LangGraph Command(resume=) 等价物）
      let resumed = 0
      if (params.resume) {
        const resumes: Array<{ task_id: string; clarification: string }> = JSON.parse(params.resume)
        for (const r of resumes) {
          const task = taskMap.get(r.task_id)
          if (!task) continue
          task.runtime.clarification = task.runtime.clarification
            ? `${task.runtime.clarification}\n${r.clarification}`
            : r.clarification
          if (task.runtime.state.kind === "blocked") {
            setTaskWaiting(task.runtime)
            task.runtime.retry_count = 0
            resumed++
          }
        }
      }

      // Phase 1: 凭据对账 —— tick 拿在途凭据直接到后台注册表取结果（运行时信道，模型不当信使）。
      // A task advances only from the matching registered job. Missing jobs are reissued with a new
      // credential; disk contents never prove that the current dispatch completed.
      let transitions = 0
      // 致命错误（余额/凭据/模型级）→ 本轮收尾后暂停整个执行，防止后续任务排队撞同一堵墙
      let fatalStop = false
      const ingestNotes: string[] = []
      const jobs = observedCoordinatorJobs(execution, yield* background.list()).filter(
        (job) => job.metadata?.coordinator_execution === execution.id,
      )

      const dispatchAction = (
        task: ScheduledTask,
        role: "worker" | "reviewer",
        action: string,
        prompt: string | (() => string),
        description: string,
      ) => {
        if (mode === "quiesce") {
          // 静默模式禁止一切签发（含返工/重审/恢复）：把任务落回稳定态，resume 后由 active tick 重新签发
          parkTaskForQuiesce(task.runtime)
          ingestNotes.push(`${task.id}: quiesce 停发（${action}），任务已落稳定态 ${task.runtime.state.kind}`)
          return
        }
        const key = issueTaskDispatch(execution.id, task.id, task.runtime, role)
        let resolved = typeof prompt === "string" ? prompt : prompt()
        if (role === "worker") {
          // 审计：记录本次生产时 worker 看到的规格指纹与图 revision
          task.runtime.artifact_spec_hash = taskSpecHash(task)
          task.runtime.artifact_graph_revision = execution.graph_revision
          // 抓产物基线：完成时据此判断"相对**本任务开工前**"是否真的产出了东西，
          // 挡住"文件本来就在、worker 一个字没动"却通过完成闸门的情况。
          // **每个任务只抓一次**：返工时若重抓，基线就变成了上一轮的产物，
          // 而因证据/措辞问题触发的返工本就不需要再改交付物（代码是好的、只是没跑验证），
          // 重抓会把它误判成"没干活"，逼 worker 做无意义的改动才能过闸门。
          task.runtime.output_baseline ??= captureOutputBaseline(worktree, task.outputs ?? [])
          // 返工 = worker 直接在项目里就地覆盖（和正常 agent 一样，git 是安全网）。
          // 不做快照/回滚：保留上一次的产物直到 worker 覆盖它，终态失败也不会把已产出的文件删空。
        }
        if (role === "reviewer" && task.runtime.artifact_spec_hash !== undefined) {
          const currentSpec = taskSpecHash(task)
          if (currentSpec !== task.runtime.artifact_spec_hash) {
            resolved = [
              `## ⚠️ 规格变更复审`,
              `本产物按旧规格（graph revision ${task.runtime.artifact_graph_revision ?? "未知"}）生产，蓝图已更新（当前 revision ${execution.graph_revision}）。`,
              "严格按下方**当前规格**核验（验收标准/说明/范围可能已变化）；不满足当前规格即判 FAIL，返工将按新规格执行。",
              "",
              resolved,
            ].join("\n")
            events.push({
              type: "re_review_new_spec",
              task_id: task.id,
              produced_graph_revision: task.runtime.artifact_graph_revision,
              produced_spec_hash: task.runtime.artifact_spec_hash,
              reviewed_graph_revision: execution.graph_revision,
              reviewed_spec_hash: currentSpec,
            })
          }
        }
        actions.push({
          action,
          task_id: task.id,
          dispatch_key: key,
          subagent_type: role,
          prompt: resolved,
          description,
        })
      }

      const blockTask = (task: ScheduledTask, detail: string) => {
        // 上报必须给人完整故事和出路：历次死因 + 可执行的人工选项，
        // 而不是只有最后一次错误摘要（否则用户面对 blocked 无从下手，弱 Main 只会盲目重试）。
        const history = task.runtime.failure_history ?? []
        const parts = [detail.slice(0, 800)]
        if (history.length > 0) {
          parts.push("", "历次失败：")
          history.forEach((f) => parts.push(`- [${f.kind}] ${f.detail.slice(0, 160)}`))
        }
        parts.push(
          "",
          "人工处理选项（由 Main 原文呈现给用户选择）：",
          "(a) 人工完成缺失步骤（如手动下载文件放到任务声明路径），再用 coordinator_tick 的 resume 附澄清恢复（例：「权重已放至 weights/model.pt，跳过下载直接继续」）；",
          "(b) coordinator_control({action:\"retry_task\"}) 换思路重派；",
          "(c) coordinator_control({action:\"cancel_task\"}) 放弃该任务（下游依赖会阻塞，需改蓝图）。",
        )
        const full = parts.join("\n")
        setTaskBlocked(task.runtime, full.slice(0, 2500))
        escalations.push({ task_id: task.id, title: task.title, detail: full })
      }

      const ingestWorker = (task: ScheduledTask, text: string, jobFailed: boolean) => {
        transitions++
        task.runtime.dispatch_recovery_count = 0
        const retryCount = task.runtime.retry_count
        const budget = task.constraints?.retry_budget ?? 3
        if (!jobFailed && parseBlockedSignal(text)) {
          blockTask(task, text.slice(0, 1500) || "Worker 报告 blocked 但未附说明。")
          return
        }
        if (jobFailed) {
          const errorClass = classifyJobError(text)
          if (errorClass === "fatal") {
            // 只有人能解决（没钱/凭据失效/模型下线）：不返工、不扣预算，
            // 阻塞本任务并暂停整个执行——这是执行级故障，接下来每个任务都会撞同一堵墙。
            recordTaskFailure(task, "致命错误", text || "（无错误输出）")
            blockTask(task, fatalErrorAdvice(text))
            events.push({ type: "fatal_error", task_id: task.id, detail: text.slice(0, 300) })
            fatalStop = true
            return
          }
          if (errorClass === "transient") {
            // 系统自愈类（限流/过载/瞬时网络）：不是 worker 的质量问题，不扣重试预算。
            // 会话内退避已经重试过才走到这一步；换新凭据重派，AIMD 容量层同时在降并发。
            // 与 owner takeover 共用 dispatch_recovery_count 上限，防持续故障无限重派。
            const recoveryCount = task.runtime.dispatch_recovery_count
            if (recoveryCount >= 3) {
              blockTask(
                task,
                `持续限流/网络故障（会话内退避 + 3 次换凭据重派均未成功），需人工介入。最后错误：${text.slice(0, 500)}\n可等待一段时间后 coordinator_control({action:"retry_task"}) 重试，或 /models 换模型。`,
              )
              return
            }
            task.runtime.dispatch_recovery_count = recoveryCount + 1
            dispatchAction(
              task,
              "worker",
              "dispatch_worker",
              () =>
                [
                  "## 瞬时故障恢复",
                  "上一个生产 job 因限流/网络等瞬时故障中断（非任务失败），请重新完整执行本任务。",
                  "",
                  buildWorkerPrompt(task, worktree, executionDir, taskMap),
                ].join("\n"),
              `瞬时故障恢复: ${task.title}`,
            )
            events.push({ type: "recover", task_id: task.id, via: "transient_error", role: "worker" })
            ingestNotes.push(`${task.id}: worker job 因瞬时故障（限流/网络）中断，已换新凭据重派（不计入重试预算）`)
            return
          }
          // 修复"失忆返工"：错误原文必须进履历和返工提示词（旧代码只写"生产失败，第 N 次返工"，
          // 新 worker 不知道上次死在哪，只会原样重跑同一条超时命令直到预算耗尽）。
          recordTaskFailure(task, "job 失败", text || "（无错误输出）")
          if (retryCount < budget) {
            task.runtime.retry_count = retryCount + 1
            dispatchAction(
              task,
              "worker",
              "dispatch_rework",
              () =>
                [
                  buildReworkPrompt(
                    task,
                    `生产失败（第 ${retryCount + 1}/${budget} 次返工）。错误摘要：\n${text.slice(0, 1500) || "（无错误输出）"}`,
                  ),
                  buildWorkerPrompt(task, worktree, executionDir, taskMap),
                ].join("\n\n"),
              `返工: ${task.title}`,
            )
          } else {
            blockTask(task, `生产多次失败、重试预算耗尽，需人工介入。最后输出摘要：${text.slice(0, 800)}`)
          }
          return
        }
        // Gate A: 通用降级措辞检测
        const fallbackHits = text ? detectFallbackKeywords(text) : []
        if (fallbackHits.length > 0) {
          recordTaskFailure(task, "降级措辞", `检测到：${fallbackHits.join("、")}`)
          if (retryCount < budget) {
            task.runtime.retry_count = retryCount + 1
            dispatchAction(
              task,
              "worker",
              "dispatch_rework",
              () =>
                [
                  buildReworkPrompt(task, `检测到降级措辞: ${fallbackHits.join(", ")}`),
                  buildWorkerPrompt(task, worktree, executionDir, taskMap),
                ].join("\n\n"),
              `退回重做（降级措辞: ${fallbackHits.slice(0, 3).join(", ")}）`,
            )
          } else {
            blockTask(task, `多次返工后仍含降级措辞（${fallbackHits.join(", ")}），重试预算耗尽，需人工决定。`)
          }
          return
        }
        // Gate A：产出契约闸门——声明的 outputs 必须真的出现在项目里。
        // 这是 outputs 契约的机制兑现：不再是"worker 说完成就算完成"，也堵死"绕开约定另找地方写"。
        const declared = verifyDeclaredOutputs(worktree, task.outputs ?? [])
        if (!declared.ok) {
          recordTaskFailure(task, "产出未落盘", `缺少：${declared.missing.join("、")}`)
          if (retryCount >= budget) {
            blockTask(
              task,
              `声明的产出始终未落盘（缺少：${declared.missing.join("、")}），重试预算耗尽，需人工介入。`,
            )
            return
          }
          task.runtime.retry_count = retryCount + 1
          dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () =>
              [
                `## 产出未落盘：${task.title}`,
                `本任务声明要产出以下文件，但它们不在项目里：${declared.missing.join("、")}`,
                "请把交付物写到**项目内声明的路径**（不是执行实例目录），再提交。",
                "",
                failureGuidance(task),
                "",
                buildWorkerPrompt(task, worktree, executionDir, taskMap),
              ].join("\n"),
            `补产出: ${task.title}（缺 ${declared.missing.length} 个，第 ${retryCount + 1}/${budget} 次）`,
          )
          return
        }
        // Gate A2：产物相对派发前基线必须真的变了。只查"文件存在"分不清
        // "本轮真的产出了东西"和"这文件本来就在、worker 一个字没动"。
        if ((task.outputs ?? []).length > 0 && task.constraints?.adopt_existing_outputs !== true) {
          const drift = outputsChangedSinceBaseline(worktree, task.outputs ?? [], task.runtime.output_baseline)
          if (!drift.changed) {
            recordTaskFailure(task, "产物未变更", `声明的产物与派发前完全一致：${drift.unchanged.join("、")}`)
            if (retryCount >= budget) {
              blockTask(
                task,
                `声明的产物始终与派发前一致（${drift.unchanged.join("、")}），未见本轮产出，重试预算耗尽，需人工介入。` +
                  `若本任务本就无需改动这些文件（如只做校验/只读分析），请让 architect 加 constraints.adopt_existing_outputs: true。`,
              )
              return
            }
            task.runtime.retry_count = retryCount + 1
            dispatchAction(
              task,
              "worker",
              "dispatch_worker",
              () =>
                [
                  `## 产物未发生变更：${task.title}`,
                  `声明的这些文件与派发前逐字节一致，未见本轮产出：${drift.unchanged.join("、")}`,
                  "请真正完成本任务的改动并写入声明路径；若你认为无需改动，请以 blocked 说明理由，不要空转。",
                  "",
                  failureGuidance(task),
                  "",
                  buildWorkerPrompt(task, worktree, executionDir, taskMap),
                ].join("\n"),
              `产物未变更: ${task.title}（第 ${retryCount + 1}/${budget} 次）`,
            )
            return
          }
        }
        // Gate B0/B: 产物落盘 + 证据门禁（磁盘是唯一事实源）。
        // 证据返工同样吃重试预算：门禁摩擦不允许无限循环（真实事故：措辞踩不中信号词，attempt 无限重派）
        const evidence = checkWorkerEvidence(task, text, worktree, executionDir)
        if (!evidence.ok) {
          recordTaskFailure(task, "证据门禁", evidence.reason ?? "证据不达标")
          if (retryCount >= budget) {
            blockTask(
              task,
              `证据门禁多次未通过（${evidence.reason ?? "原因未记录"}），重试预算耗尽，需人工介入。产物可能已合格、只是证据表述不达标——请人工核查 ${taskArtifactDir(executionDir, task)} 后决定放行方式。`,
            )
            return
          }
          task.runtime.retry_count = retryCount + 1
          dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () =>
              [
                evidence.reworkPrompt ?? `## 补充证据：${evidence.reason ?? task.title}`,
                failureGuidance(task),
                buildWorkerPrompt(task, worktree, executionDir, taskMap),
              ].join("\n\n"),
            `补充证据: ${task.title}（${evidence.reason ?? ""}，第 ${retryCount + 1}/${budget} 次）`,
          )
          return
        }
        // 门禁全过：生产阶段的失败履历清零（审查若 FAIL 会另起新账，不背旧债）
        task.runtime.failure_history = undefined
        outbox.push(
          prepareArtifactCommit(
            task,
            task.runtime.state.kind === "worker_running" ? task.runtime.state.job_id : "",
            executionDir,
            worktree,
          ),
        )
        // 产物已经在项目里了——不再需要"持续投影"把沙箱内容搬出来。
        // 一律派 reviewer：曾按 verification_mode 给 executable_check 免审，但那恰恰把审查
        // 从最该审的编码任务上摘掉了，而免审依据只是"正则在 worker 自述里匹到了运行痕迹词"——
        // 用最弱的证据豁免最重要的核验。降成本应走快模型（按角色配 model），不是取消 reviewer。
        dispatchAction(
          task,
          "reviewer",
          "dispatch_reviewer",
          buildReviewPrompt(task, worktree, executionDir, text || "（无摘要，直接读项目内产物核查）"),
          `审查: ${task.title}`,
        )
      }

      const ingestReviewerFailure = (task: ScheduledTask, errorText: string) => {
        transitions++
        task.runtime.dispatch_recovery_count = 0
        if (classifyJobError(errorText) === "fatal") {
          // 执行级致命错误（没钱/凭据/模型）：审查再重试 2 次也一样死，直接阻塞并暂停执行
          blockTask(task, fatalErrorAdvice(errorText))
          events.push({ type: "fatal_error", task_id: task.id, detail: errorText.slice(0, 300) })
          fatalStop = true
          return
        }
        const failureCount = task.runtime.review_failure_count
        if (failureCount < 2) {
          task.runtime.review_failure_count = failureCount + 1
          dispatchAction(
            task,
            "reviewer",
            "dispatch_reviewer",
            buildReviewPrompt(task, worktree, executionDir, "（审查中断重试：直接读产物目录核查）"),
            `重审: ${task.title}`,
          )
        } else {
          blockTask(task, "审查多次失败，需人工介入。")
        }
      }

      const ingestReviewer = (task: ScheduledTask, text: string, dispatchKey: string, jobID: string) => {
        transitions++
        task.runtime.dispatch_recovery_count = 0
        task.runtime.review_failure_count = 0
        if (parseBlockedSignal(text)) {
          blockTask(task, text.slice(0, 1500) || "Reviewer 报告 blocked 但未附说明。")
          return
        }
        // The matching durable job output is dispatch-bound; coordinator persists the report separately.
        const reportText = text
        const verdict = parseReviewVerdict(reportText)
        // Gate C: 审查报告合格性门禁（无明确结论 / 缺领域必含项 = 无效审查，重审上限 2 次）
        const review = verdict ? checkReviewReport(task, reportText, worktree, execution, verdict) : { ok: true }
        if (verdict === null || !review.ok) {
          const invalidCount = task.runtime.review_invalid_count
          if (invalidCount < 2) {
            task.runtime.review_invalid_count = invalidCount + 1
            dispatchAction(
              task,
              "reviewer",
              "dispatch_reviewer",
              [
                review.reReviewPrompt ??
                  `## 重审（报告无效）：${task.title}\n上一次审查未给出明确的「审查结论: PASS」或「审查结论: FAIL」。`,
                buildReviewPrompt(task, worktree, executionDir, "（重审：直接读产物目录核查）"),
              ].join("\n\n"),
              `重审（${review.reason ?? "缺少明确 PASS/FAIL 结论"}）`,
            )
          } else {
            blockTask(
              task,
              `连续多次审查报告无效，需人工介入。最后一次：${verdict === null ? "未识别到明确 PASS/FAIL 结论" : (review.reason ?? "审查报告未通过合格性门禁")}`,
            )
          }
          return
        }
        task.runtime.review_invalid_count = 0
        outbox.push(prepareReviewReport(task, reportText, dispatchKey, jobID, executionDir))
        events.push({
          type: "review_audit",
          task_id: task.id,
          verdict,
          produced_graph_revision: task.runtime.artifact_graph_revision,
          produced_spec_hash: task.runtime.artifact_spec_hash,
          reviewed_graph_revision: execution.graph_revision,
          reviewed_spec_hash: taskSpecHash(task),
        })
        if (verdict === "FAIL") {
          // 审查未通过 → 派 worker 携审查报告返工（预算内）
          recordTaskFailure(task, "审查 FAIL", reportText)
          const retryCount = task.runtime.retry_count
          const budget = task.constraints?.retry_budget ?? 3
          if (retryCount < budget) {
            task.runtime.retry_count = retryCount + 1
            dispatchAction(
              task,
              "worker",
              "dispatch_rework",
              () =>
                [
                  buildReworkPrompt(task, `审查未通过（FAIL）。审查报告摘录：\n${reportText.slice(0, 1800)}`),
                  buildWorkerPrompt(task, worktree, executionDir, taskMap),
                ].join("\n\n"),
              `返工（审查 FAIL）: ${task.title}`,
            )
          } else {
            blockTask(task, `审查多次 FAIL 且重试预算耗尽。最后审查报告摘录：${reportText.slice(0, 800)}`)
          }
          return
        }
        const artifactRevision = taskArtifactRevision(task.runtime)
        if (artifactRevision) {
          outbox.push({
            kind: "cleanup_scratch",
            task_id: task.id,
            artifact_revision: artifactRevision,
            path: path.join(taskArtifactDir(executionDir, task), "scratch"),
          })
        }
        // 人工放行：审查 PASS 只能把任务送到"等人批准"，真正完成必须经 approve_task。
        // 这是把「机器判不了」从提示词文案变成状态机约束——此前 human_judgment 只是在
        // 审查提示词里写一句"需人工最终确认"，reviewer 照样能 PASS 直接把任务判完成。
        if (requiresHumanApproval(task)) {
          setTaskAwaitingApproval(task.runtime, reportText)
          events.push({ type: "awaiting_human_approval", task_id: task.id })
          ingestNotes.push(`${task.id}: 审查通过，但本任务要求人工批准，已停在 awaiting_human_approval`)
          return
        }
        setTaskCompleted(task.runtime)
      }

      for (const task of tasks) {
        const d = taskDispatch(task.runtime)
        if (!d || d.role === "architect") continue
        const role = d.role

        // 旧代际 job（凭据不符）一律终止：确定性替代，防止两代 worker 双写同一产物目录
        for (const j of jobs) {
          if (j.status !== "running") continue
          if (belongsToTask(j, task.id) && !(d && matchesDispatch(j, d.key, d.job_id))) {
            outbox.push({ kind: "cancel_job", job_id: j.id })
            ingestNotes.push(
              `${task.id}: 终止旧代际 job「${(j.title ?? j.id).slice(0, 60)}」（当前凭据 ${d?.key ?? "无"}）`,
            )
            events.push({
              type: "supersede",
              task_id: task.id,
              job_title: (j.title ?? j.id).slice(0, 80),
            })
          }
        }

        const match = d ? jobs.filter((j) => matchesDispatch(j, d.key, d.job_id)) : []
        const finished = match.find((j) => j.status !== "running")
        if (finished && d) {
          const ownershipLost = ["orphaned", "superseded"].includes(String(finished.metadata?.coordinator_job_status))
          if (ownershipLost) {
            outbox.push({ kind: "cancel_job", job_id: finished.id })
            const recoveryCount = task.runtime.dispatch_recovery_count
            if (recoveryCount >= 3) {
              blockTask(task, `${role === "worker" ? "生产" : "审查"}连续 3 次失去 job owner，需人工介入。`)
              continue
            }
            task.runtime.dispatch_recovery_count = recoveryCount + 1
            if (role === "worker") {
              dispatchAction(
                task,
                "worker",
                "dispatch_worker",
                () =>
                  [
                    "## Owner takeover 恢复",
                    "上一个 job owner lease 已失效；旧 owner 的迟到提交会被 epoch fence 拒绝。",
                    "",
                    buildWorkerPrompt(task, worktree, executionDir, taskMap),
                  ].join("\n"),
                `Owner 恢复: ${task.title}`,
              )
            } else {
              dispatchAction(
                task,
                "reviewer",
                "dispatch_reviewer",
                buildReviewPrompt(task, worktree, executionDir, "（Reviewer owner 失效后重新核查）"),
                `Owner 恢复重审: ${task.title}`,
              )
            }
            events.push({ type: "recover", task_id: task.id, via: "owner_epoch", role })
            ingestNotes.push(`${task.id}: ${role} owner lease 失效，已用新凭据接管`)
            continue
          }
          if (finished.status === "cancelled") {
            // 被外部取消（主会话打断的级联、手工 kill）不是 worker/reviewer 的质量问题：
            // 禁止走正常摄入——空输出会被证据门禁误判成"返工"烧掉重试预算（真实事故：
            // 用户连续打断 Main 三次，t-003 预算被烧光落 blocked）。换新凭据重派，不扣预算；
            // 与 owner takeover 共用 dispatch_recovery_count 上限，防外部反复取消造成无限重派。
            const recoveryCount = task.runtime.dispatch_recovery_count
            if (recoveryCount >= 3) {
              blockTask(task, `${role === "worker" ? "生产" : "审查"} job 连续 3 次被外部取消，需人工介入。`)
              continue
            }
            task.runtime.dispatch_recovery_count = recoveryCount + 1
            if (role === "worker") {
              dispatchAction(
                task,
                "worker",
                "dispatch_worker",
                () =>
                  [
                    "## 外部取消恢复",
                    "上一个生产 job 被外部取消（非任务失败），请重新完整执行本任务。",
                    "",
                    buildWorkerPrompt(task, worktree, executionDir, taskMap),
                  ].join("\n"),
                `外部取消恢复: ${task.title}`,
              )
            } else {
              dispatchAction(
                task,
                "reviewer",
                "dispatch_reviewer",
                buildReviewPrompt(task, worktree, executionDir, "（审查 job 被外部取消后重新核查）"),
                `外部取消恢复重审: ${task.title}`,
              )
            }
            events.push({ type: "recover", task_id: task.id, via: "external_cancel", role })
            ingestNotes.push(`${task.id}: ${role} job 被外部取消，已换新凭据重派（不计入重试预算）`)
            continue
          }
          observeTaskDispatch(task.runtime, finished.id, finished.started_at)
          const failed = finished.status === "error"
          const text = failed ? (finished.error ?? "") : (finished.output ?? "").slice(0, 60_000)
          events.push({
            type: "result",
            task_id: task.id,
            worker_type: role,
            status: failed ? "failed" : "completed",
            key: d.key,
          })
          if (role === "worker") ingestWorker(task, text, failed)
          else if (failed) ingestReviewerFailure(task, text)
          else ingestReviewer(task, text, d.key, finished.id)
          continue
        }
        if (match.some((j) => j.status === "running")) continue // 在跑，等 listen 叫醒
        if (d.state === "issued" && durableActionKeys.has(d.key)) {
          ingestNotes.push(`${task.id}: 重投尚未领取的 durable dispatch ${d.key}`)
          continue
        }

        // A claim renews the lease while task registers the background job. Looking only at
        // issued_at would supersede a freshly claimed action that waited in the scheduler queue.
        const dispatchActivityAt = d?.started_at ?? d?.claimed_at ?? d?.issued_at
        if (d && dispatchActivityAt !== undefined && Date.now() - dispatchActivityAt < DISPATCH_GRACE_MS) {
          ingestNotes.push(
            `${task.id}: 凭据 ${d.key} ${d.state ?? "issued"}（${Math.round((Date.now() - dispatchActivityAt) / 1000)}s 前更新），等待`,
          )
          continue
        }
        // Missing/expired registry entry: invalidate the old credential and reissue the same stage.
        // A delayed scheduler action will be rejected by task's atomic claim check.
        const recoveryCount = task.runtime.dispatch_recovery_count
        if (recoveryCount >= 3) {
          blockTask(task, `${role === "worker" ? "生产" : "审查"}派发连续 3 次未注册后台任务，需人工介入。`)
          continue
        }
        task.runtime.dispatch_recovery_count = recoveryCount + 1
        if (role === "worker") {
          dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () =>
              [
                "## 派发中断恢复",
                "上一次派发没有对应的已注册后台任务。旧凭据已经失效，请在项目声明路径上重新完整写入产物。",
                "",
                buildWorkerPrompt(task, worktree, executionDir, taskMap),
              ].join("\n"),
            `中断恢复: ${task.title}`,
          )
          ingestNotes.push(`${task.id}: worker 凭据 ${d?.key ?? "无"} 未注册，已签发新凭据`)
          events.push({ type: "recover", task_id: task.id, via: "reissue", role: "worker" })
        } else {
          dispatchAction(
            task,
            "reviewer",
            "dispatch_reviewer",
            buildReviewPrompt(task, worktree, executionDir, "（审查派发中断重试：直接读取产物核查）"),
            `重审（派发恢复）: ${task.title}`,
          )
          ingestNotes.push(`${task.id}: reviewer 凭据 ${d?.key ?? "无"} 未注册，已签发新凭据`)
          events.push({ type: "recover", task_id: task.id, via: "reissue", role: "reviewer" })
        }
      }

      // 阶段里程碑（architect）在途凭据对账
      if (graph.phases) {
        for (const phase of graph.phases) {
          const phaseRuntime = runtime.phases[String(phase.id)]
          const pd = phaseDispatch(phaseRuntime)
          if (!pd) continue
          const phaseMatch = jobs.filter((j) => matchesDispatch(j, pd.key, pd.job_id))
          const phaseFinished = phaseMatch.find((j) => j.status !== "running")
          if (phaseFinished) {
            observePhaseDispatch(phaseRuntime, phaseFinished.id, phaseFinished.started_at)
            if (phaseFinished.status === "completed") {
              // 解析里程碑结论——此前只看 job 跑完没有，结论只字不看：architect 报告
              // "发现 5 个严重问题"照样把阶段标为 satisfied，里程碑审查形同虚设。
              const report = phaseFinished.output ?? ""
              const milestoneVerdict = parseReviewVerdict(report)
              if (milestoneVerdict === "FAIL") {
                setPhaseFailed(phaseRuntime, report)
                escalations.push({
                  task_id: `phase-${phase.id}`,
                  title: `阶段 ${phase.id} 里程碑审查未通过`,
                  detail: [
                    `阶段 ${phase.id} 的里程碑审查判定 FAIL，更高阶段已被屏障挡住，不会继续派发。`,
                    `审查报告摘录：${report.slice(0, 800)}`,
                    "处置选项（由 Main 原文呈现给用户）：(a) 让 architect 增量发布修复任务（重新发布蓝图会复位本阶段）；" +
                      "(b) 用 coordinator_control 重试相关任务；(c) 放弃该阶段目标并改蓝图。",
                  ].join("\n"),
                })
                ingestNotes.push(`phase-${phase.id}: 里程碑审查 FAIL，阶段进入 failed，更高阶段暂停派发`)
              } else if (milestoneVerdict === "PASS") {
                setPhaseSatisfied(phaseRuntime)
              } else {
                // 无明确结论 = 无效报告：不放行也不判死，清掉凭据等下轮重审（受 review_count 预算约束）
                clearPhaseDispatch(phaseRuntime)
                ingestNotes.push(`phase-${phase.id}: 里程碑报告缺少明确「审查结论：PASS/FAIL」，将重审`)
              }
            } else clearPhaseDispatch(phaseRuntime)
            events.push({
              type: "result",
              task_id: `phase-${phase.id}`,
              worker_type: "architect",
              status: phaseFinished.status,
            })
          } else if (pd.state === "issued" && durableActionKeys.has(pd.key)) {
            ingestNotes.push(`phase-${phase.id}: 重投尚未领取的 durable dispatch ${pd.key}`)
          } else if (
            phaseMatch.length === 0 &&
            Date.now() - (pd.started_at ?? pd.claimed_at ?? pd.issued_at) >= DISPATCH_GRACE_MS
          ) {
            clearPhaseDispatch(phaseRuntime)
          }
        }
      }

      if (mode === "active") {
        tasks
          .filter((task) => task.runtime.state.kind === "review_ready")
          .forEach((task) =>
            dispatchAction(
              task,
              "reviewer",
              "dispatch_reviewer",
              buildReviewPrompt(task, worktree, executionDir, "（迁移恢复：直接读取产物核查）"),
              `审查: ${task.title}`,
            ),
          )
      }

      // Phase 2: 找出就绪任务（DAG 入度=0，依赖全部 completed）；依赖被取消的任务阻塞并升级。
      // phase 是硬时序屏障：低阶段任务未全部终态前，高阶段任务不就绪——architect 漏写依赖边时的兜底
      // （真实事故：config 依赖 utils 的函数但没写边，被并行派发）。里程碑审查保持异步，不参与屏障。
      const phaseBarrierBlocked = (task: ScheduledTask) => {
        if (task.phase === undefined) return false
        const lowerTaskPending = tasks.some((other) => {
          if (other.phase === undefined || other.phase >= task.phase!) return false
          const status = taskPublicStatus(other.runtime)
          return status !== "completed" && status !== "cancelled"
        })
        if (lowerTaskPending) return true
        // 里程碑审查现在**参与屏障**：声明了 milestone_review 的低阶段未通过审查前，
        // 不放行更高阶段。此前它被明确排除在屏障外，加上结论从不被解析，
        // 等于跨任务一致性问题永远拦不住任何东西。
        return (graph.phases ?? []).some((phase) => {
          if (!phase.milestone_review || phase.id >= task.phase!) return false
          const phaseRuntime = runtime.phases[String(phase.id)]
          if (!phaseRuntime) return false
          // 该阶段没有任务（空阶段）不构成屏障
          if (!tasks.some((other) => other.phase === phase.id)) return false
          return phaseRuntime.state.kind !== "satisfied"
        })
      }
      const readyTasks: ScheduledTask[] = []
      for (const task of tasks) {
        if (task.runtime.state.kind !== "waiting") continue
        if (phaseBarrierBlocked(task)) continue
        const depIds = getDependencyIds(task)
        const cancelledDeps = depIds.filter((id) => taskMap.get(id)?.runtime.state.kind === "cancelled")
        if (cancelledDeps.length > 0) {
          blockTask(
            task,
            `依赖任务已被取消（${cancelledDeps.join(", ")}），无法继续。需 architect 修改蓝图：移除该依赖或发布替代任务。`,
          )
          continue
        }
        const allDepsCompleted = depIds.every((id) => taskMap.get(id)?.runtime.state.kind === "completed")
        if (allDepsCompleted) readyTasks.push(task)
      }

      // 文件冲突串行化：outputs 有重叠的任务不可同时在途。
      // dependencies/phase 管的是**逻辑先后**，管不到"两个互不依赖的任务碰同一个文件"——
      // 在直接工作区里那会互相覆盖（沙箱时代是各写各的副本，投影时后者静默胜出，更难发现）。
      const claimedOutputs = tasks
        .filter((task) => taskPublicStatus(task.runtime) === "running")
        .flatMap((task) => task.outputs ?? [])
      const dispatchable: ScheduledTask[] = []
      for (const task of readyTasks) {
        const overlap = outputsOverlap(task.outputs ?? [], claimedOutputs)
        if (overlap.length > 0) {
          ingestNotes.push(`${task.id}: 产出与在途任务重叠（${overlap.join("、")}），本轮串行等待`)
          continue
        }
        dispatchable.push(task)
        claimedOutputs.push(...(task.outputs ?? []))
      }

      // 并发上限：一轮最多派 MAX_PARALLEL 个 worker（含已在跑的），其余留在 pending 下轮补位
      const MAX_PARALLEL = 4
      const runningNow = tasks.filter((task) => taskPublicStatus(task.runtime) === "running").length
      const slots = Math.max(0, MAX_PARALLEL - runningNow)
      const deferredCount = Math.max(0, readyTasks.length - Math.min(dispatchable.length, slots))
      if (mode === "active") {
        for (const task of dispatchable.slice(0, slots)) {
          dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () => buildWorkerPrompt(task, worktree, executionDir, taskMap),
            task.title,
          )
        }
      }

      // Phase 3: 阶段里程碑审查（每阶段最多 2 次，全局最多 5 次）
      if (graph.phases && mode === "active") {
        for (const phase of graph.phases) {
          const phaseRuntime = runtime.phases[String(phase.id)]
          if (!phase.milestone_review) continue
          if (phaseRuntime.state.kind === "satisfied") continue
          // 里程碑现在参与屏障 → 预算耗尽而阶段仍未通过会让更高阶段永远不就绪。
          // 必须升级上报，把处置权交回用户，绝不静默停摆（这个仓库反复栽在这类无声卡死上）。
          const phaseTasksForBudget = tasks.filter((task) => task.phase === phase.id)
          const budgetExhausted = phaseRuntime.review_count >= 2 || runtime.architect_dispatch_total >= 5
          if (
            budgetExhausted &&
            phaseTasksForBudget.length > 0 &&
            phaseTasksForBudget.every((task) => task.runtime.state.kind === "completed") &&
            tasks.some((task) => task.phase !== undefined && task.phase > phase.id)
          ) {
            escalations.push({
              task_id: `phase-${phase.id}`,
              title: `阶段 ${phase.id} 里程碑审查预算耗尽但未通过`,
              detail: [
                `阶段 ${phase.id} 的任务已全部完成，但里程碑审查预算已耗尽（本阶段 ${phaseRuntime.review_count}/2，` +
                  `全局 ${runtime.architect_dispatch_total}/5）而阶段仍未判定通过。`,
                "更高阶段被屏障挡住，不会自动继续——需要人工决定。",
                phaseRuntime.state.kind === "failed"
                  ? `上次审查结论 FAIL：${(phaseRuntime.state as { report: string }).report.slice(0, 500)}`
                  : "尚未取得明确的审查结论。",
                "处置选项（由 Main 原文呈现给用户）：(a) 让 architect 增量发布修复任务并重新发布蓝图（会复位本阶段）；" +
                  "(b) 若确认无需修复，改蓝图去掉该阶段的 milestone_review 后重新发布。",
              ].join("\n"),
            })
            continue
          }
          if (phaseRuntime.state.kind !== "waiting") continue
          if (phaseRuntime.review_count >= 2) continue
          if (runtime.architect_dispatch_total >= 5) continue
          const phaseTasks = tasks.filter((task) => task.phase === phase.id)
          const allDone = phaseTasks.every((task) => task.runtime.state.kind === "completed")
          const anyRunning = phaseTasks.some((task) => {
            const status = taskPublicStatus(task.runtime)
            return status === "running" || status === "pending_review"
          })
          if (allDone && phaseTasks.length > 0) {
            const key = issuePhaseDispatch(execution.id, phase.id, phaseRuntime)
            runtime.architect_dispatch_total++
            actions.push({
              action: "milestone_review",
              task_id: `phase-${phase.id}`,
              dispatch_key: key,
              subagent_type: "architect",
              prompt: [
                `## 里程碑审查: Phase ${phase.id} — ${phase.name}`,
                "",
                `本阶段共 ${phaseTasks.length} 个任务，全部已完成。`,
                "请执行里程碑审查，检查跨任务的一致性、质量与目标对齐；若本领域有具体标准，按领域标准核对。",
                "",
                "### 本阶段任务",
                ...phaseTasks.map((t) => `- ${t.id}: ${t.title}`),
                "",
                "### 结论（必须，缺了会被判无效并重审）",
                "在报告最后**单独一行**写「审查结论：PASS」或「审查结论：FAIL」（二选一，不得写成「PASS / FAIL」）。",
                "PASS = 本阶段跨任务一致、可进入下一阶段（**在此之前后续阶段被屏障挡住不会启动**）；",
                "FAIL = 存在需修复的问题，会挡住后续阶段并上报用户；请在报告里列出问题与建议的修复任务。",
              ].join("\n"),
              description: `里程碑审查: Phase ${phase.name}`,
            })
          }
          if (anyRunning) break
        }
      }

      // Phase 4: 整体完成检查（cancelled 视为终态：被显式取消的节点不阻塞收工，但至少要有一个 completed）
      const completedCount = tasks.filter((task) => taskPublicStatus(task.runtime) === "completed").length
      const cancelledCount = tasks.filter((task) => taskPublicStatus(task.runtime) === "cancelled").length
      const allSucceeded =
        completedCount > 0 &&
        tasks.every((task) => {
          const status = taskPublicStatus(task.runtime)
          return status === "completed" || status === "cancelled"
        })
      const pendingCount = tasks.filter((task) => taskPublicStatus(task.runtime) === "pending").length
      const runningCount = tasks.filter((task) => taskPublicStatus(task.runtime) === "running").length
      const blockedCount = tasks.filter((task) => taskPublicStatus(task.runtime) === "blocked").length
      const inFlightCount = tasks.filter((task) => taskDispatch(task.runtime) !== undefined).length
      const canProgress = actions.length > 0 || inFlightCount > 0
      const stalled = !canProgress && !allSucceeded

      // description prefix is diagnostic only. The prompt sentinel is claimed atomically by task,
      // then copied into structured job metadata for reconciliation.
      for (const a of actions) {
        if (!a.description.startsWith(`[${a.dispatch_key}]`)) a.description = `[${a.dispatch_key}] ${a.description}`
        a.prompt = `<!--dispatch:${a.dispatch_key}-->\n${a.prompt}`
      }

      // Events commit with the runtime revision. JSONL is no longer a recovery authority.
      for (const a of actions)
        events.push({
          type: "dispatch",
          action: a.action,
          task_id: a.task_id,
          key: a.dispatch_key,
          subagent: a.subagent_type,
          description: a.description,
        })
      for (const e of escalations) events.push({ type: "escalate", task_id: e.task_id, detail: e.detail.slice(0, 300) })
      for (const n of ingestNotes) events.push({ type: "reconcile", note: n })
      events.push({
        type: "tick",
        total: graph.tasks.length,
        completed: tasks.filter((task) => taskPublicStatus(task.runtime) === "completed").length,
        running: runningCount,
        pending: pendingCount,
        blocked: blockedCount,
        actions: actions.length,
      })
      if (allSucceeded && mode === "active") {
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:completed`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "completed",
          text: [
            `<coordinator-event execution="${execution.id}" status="completed">`,
            `执行实例 ${execution.id} 已完成，${completedCount}/${tasks.length} 个任务通过生产与审查${cancelledCount > 0 ? `，${cancelledCount} 个任务被用户取消` : ""}。`,
            `正式产物根目录：${path.join(execution.directory, "artifacts")}`,
            "项目工作区已持续同步最新过审产物（每次过闸自动覆盖更新；.stodex 为完整审计历史）。向用户指认项目内路径，不要让用户去 .stodex 取文件。",
            ...tasks
              .filter((task) => taskPublicStatus(task.runtime) === "completed")
              .map((task) => `- ${task.id} ${task.title}: ${taskArtifactDir(execution.directory, task)}`),
            "请先调用 coordinator_status 做最终代码判据核验，然后向用户给出交付摘要：完成内容、正式产物路径、验证证据和剩余风险。不要重新派发已完成任务。",
            "</coordinator-event>",
          ].join("\n"),
        })
      } else if (escalations.length > 0 && canProgress && mode === "active") {
        // 单任务 blocked 即时上报（不等全局停滞）：管线继续推进，但 Main 必须立刻知道有任务需要用户介入。
        // notification_id 带升级内容指纹：同一批升级只发一次，新的升级产生新通知。
        const fingerprint = createHash("sha256")
          .update(escalations.map((item) => `${item.task_id}:${item.detail}`).join("|"))
          .digest("hex")
          .slice(0, 16)
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:escalated:${fingerprint}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "blocked",
          text: [
            `<coordinator-event execution="${execution.id}" status="blocked">`,
            `本轮有 ${escalations.length} 个任务升级为 blocked（其余任务仍在推进，调度未停）。`,
            ...escalations.map((item) => `- ${item.task_id} ${item.title}: ${item.detail.slice(0, 300).replace(/\n/g, " ")}`),
            "请先 coordinator_status 核验，然后把每条「待澄清」用 question 问用户；拿到答复后 coordinator_tick(resume=...) 解冻。无需干预其余在途任务。",
            "</coordinator-event>",
          ].join("\n"),
        })
      } else if (stalled && mode === "active") {
        const blockedTasks = tasks.filter((task) => task.runtime.state.kind === "blocked")
        const detail = blockedTasks
          .map((task) => `${task.id} ${task.title}: ${taskBlockedReason(task.runtime) ?? "原因未记录"}`)
          .join("\n")
        const incident = tasks.map((task) => `${task.id}:${task.runtime.revision}:${task.runtime.state.kind}`).join("|")
        const fingerprint = createHash("sha256").update(`${incident}\n${detail}`).digest("hex").slice(0, 16)
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:${blockedTasks.length > 0 ? "blocked" : "failed"}:${fingerprint}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: blockedTasks.length > 0 ? "blocked" : "failed",
          text: [
            `<coordinator-event execution="${execution.id}" status="${blockedTasks.length > 0 ? "blocked" : "failed"}">`,
            blockedTasks.length > 0
              ? `执行已暂停，存在 ${blockedTasks.length} 个需要用户介入的任务。`
              : "执行已停滞，当前没有可派发任务或在途任务。",
            detail,
            "请调用 coordinator_status 核验当前状态。blocked 时由 Main 使用 question 向用户逐项澄清；拿到答复后调用 coordinator_tick(resume=...) 恢复。禁止绕过状态机直接派 worker/reviewer。",
            "</coordinator-event>",
          ]
            .filter(Boolean)
            .join("\n"),
        })
      }
      writeTaskRuntime(execution, runtime, lease, {
        events,
        outbox,
        dispatch_actions: actions,
        ...(allSucceeded && mode === "active" ? { execution_status: "completed" as const } : {}),
      })
      // 投影回写以本轮起始 revision 做 CAS：tick 期间用户发布过新蓝图 → 放弃回写（只是幂等规范化），
      // 用户发布已产生 wake，Reactor 会带新图重新对账。绝不允许旧图以"最新 revision+1"覆盖用户变更。
      let graphWriteNote = ""
      try {
        publishTaskGraph(execution, graph, graphRevisionAtStart)
      } catch {
        graphWriteNote = `本轮 tick 期间蓝图已被并发发布（revision 已前移），放弃本轮规范化回写，下轮以新图对账。`
      }
      // 致命错误 → 用完整暂停原语（撤在途凭据、取消 job、bump control_epoch），
      // 而不是裸改状态字段——继续跑只会让每个后续任务重复撞同一堵墙（没钱/凭据失效/模型下线）。
      if (fatalStop && (execution.status === "active" || execution.status === "pausing")) {
        pauseCoordinatorExecution(execution)
        execution.status = getCoordinatorExecution(worktree, execution.id)?.status ?? execution.status
      }
      yield* drainCoordinatorOutbox(execution, background)
      if (allSucceeded && mode === "active") execution.status = "completed"

      const lines: string[] = []
      if (importNote) lines.push(importNote, "")
      if (graphWriteNote) lines.push(`⚠️ ${graphWriteNote}`, "")
      if (fatalStop) {
        lines.push(`## 🛑 致命错误——已暂停整个执行（状态: ${execution.status}）`)
        lines.push("余额/凭据/模型级故障重试无用，继续派发只会让每个任务失败一遍。")
        lines.push("请把阻塞任务理由中的「人工处理选项」原文呈现给用户，等用户处理后 resume。")
        lines.push("")
      }
      if (mode === "quiesce") {
        lines.push(`## ⏸ Quiesce 模式（执行状态: ${execution.status}）`)
        lines.push("本轮只对账在途结果、不签发任何新派发；恢复调度需 coordinator_control({action:\"resume\"})。")
        lines.push("")
      }
      lines.push(`## 调度状态`)
      lines.push(`- 总任务: ${graph.tasks.length}`)
      lines.push(`- 已完成: ${completedCount}`)
      lines.push(`- 运行中: ${runningCount}`)
      lines.push(`- 待调度: ${pendingCount}`)
      lines.push(`- 阻塞: ${blockedCount}`)
      if (cancelledCount > 0) lines.push(`- 已取消: ${cancelledCount}`)
      if (graph.phases?.some((p) => p.milestone_review)) {
        lines.push(`- Architect 派发预算: 已用 ${runtime.architect_dispatch_total}/5（每阶段最多 2 次）`)
      }
      if (deferredCount > 0) {
        lines.push(`- 并发上限 ${MAX_PARALLEL}：本轮暂缓 ${deferredCount} 个就绪任务，下轮自动补位`)
      }
      lines.push("")

      if (ingestNotes.length > 0) {
        lines.push(`## ⏱ 凭据对账记录（${ingestNotes.length} 项）`)
        for (const n of ingestNotes) lines.push(`- ${n}`)
        lines.push("")
      }

      if (schemaFixes.length > 0) {
        lines.push(`## ⚠️ 任务图不符合规范，已自动归一（${schemaFixes.length} 处）`)
        for (const f of schemaFixes) lines.push(`- ${f}`)
        lines.push(
          "请把此清单上报 Main：task-graph.json 只应包含静态字段 id/type/title/description/verification_mode/domain_ref/dependencies/phase/acceptance_criteria/constraints。",
        )
        lines.push("")
      }

      // blocked 不再全局急停：一个任务卡住不陪葬整条管线。本轮有升级但其余任务仍可推进 → 记账继续，
      // 无路可走时（下方唯一停机出口）才统一 ⛔ 上报。
      if (escalations.length > 0 && canProgress) {
        lines.push(`## ⚠️ 本轮 ${escalations.length} 个任务升级为 blocked（已记账，继续调度）`)
        lines.push(
          "以下任务需用户介入，原因已写入 runtime，等无事可做时收尾统一 ⛔ 上报。**不要停止调度**：继续执行行动清单 / listen。",
        )
        for (const e of escalations)
          lines.push(`- ${e.task_id} — ${e.title}：${e.detail.slice(0, 200).replace(/\n/g, " ")}`)
        lines.push("")
      }

      if (actions.length > 0) {
        lines.push(`## 行动清单 (${actions.length} 项)`)
        lines.push("")
        lines.push("以下为程序化 Dispatcher 即将领取的诊断清单；Main/Scheduler 不得手工调用 task 派发：")
        lines.push("")
        for (let i = 0; i < actions.length; i++) {
          const a = actions[i]
          lines.push(`### ${i + 1}. ${a.action} — ${a.description}`)
          lines.push(`- task_id: ${a.task_id}`)
          lines.push(`- subagent_type: ${a.subagent_type}`)
          lines.push(`- description: ${a.description}（原样传给 task 工具，勿改——含 [task_id] 前缀供诊断/终止定位）`)
          lines.push(`- background: true`)
          lines.push(`- prompt:`)
          lines.push("```")
          lines.push(a.prompt)
          lines.push("```")
          lines.push("")
        }
      }

      if (actions.length === 0 && inFlightCount > 0) {
        lines.push("## 等待中")
        lines.push("在途任务尚未完成。Reactor 会在 job 结束后自动唤醒并再次对账；coordinator_listen 仅供调试观察。")
      }

      // 唯一停机出口：无可派发且无在途。全干净 → 报完成；否则一次性汇总全部 blocked + 停滞诊断
      if (!canProgress && mode === "quiesce") {
        lines.push("## 静默对账完成")
        lines.push("无在途任务。Reactor 将按执行状态收敛（pausing→paused / cancelling→cancelled）并通知 Main。")
        releaseCoordinatorLease(execution, leaseOwner)
      } else if (!canProgress) {
        const blockedTasks = tasks.filter((task) => task.runtime.state.kind === "blocked")
        if (blockedTasks.length === 0 && allSucceeded) {
          lines.push("## 所有任务已完成")
        } else {
          lines.push("## ⛔ 停止调度 —— 返回 Main Agent（需要用户介入）")
          lines.push("")
          if (blockedTasks.length > 0) {
            lines.push(`### 待用户澄清（${blockedTasks.length} 个 blocked）`)
            lines.push(
              "**不要把它们当作 task 派发**。Main 向用户澄清后重新派发 scheduler，届时首次 tick 传 `resume:[{task_id, clarification}]` 解冻。",
            )
            for (const task of blockedTasks) {
              lines.push(`\n#### ${task.id} — ${task.title}`)
              lines.push(taskBlockedReason(task.runtime) ?? "（原因未记录）")
            }
            lines.push("")
          }
          const stuck = tasks.filter((task) => {
            const status = taskPublicStatus(task.runtime)
            return status !== "completed" && status !== "blocked" && status !== "cancelled"
          })
          if (stuck.length > 0) {
            lines.push(`### 停滞诊断（${stuck.length} 个任务无法推进）`)
            for (const task of stuck) {
              if (task.runtime.state.kind === "waiting") {
                const unmet = getDependencyIds(task).filter((id) => taskMap.get(id)?.runtime.state.kind !== "completed")
                const unknown = unmet.filter((id) => !taskMap.has(id))
                const blockedDeps = unmet.filter((id) => taskMap.get(id)?.runtime.state.kind === "blocked")
                const barrier = phaseBarrierBlocked(task) ? `前置阶段未完成（本任务 phase ${task.phase}）` : ""
                lines.push(
                  `- ${task.id}: ${task.title} — 待依赖: ${unmet.join(", ") || barrier || "无（异常）"}${blockedDeps.length ? `（${blockedDeps.join(", ")} 已 blocked，须先澄清解冻）` : ""}${unknown.length ? `；⚠️ 图中不存在的依赖ID: ${unknown.join(", ")}` : ""}${unmet.length && barrier ? `；${barrier}` : ""}`,
                )
              } else {
                lines.push(`- ${task.id}: ${task.title} — state=${task.runtime.state.kind}`)
              }
            }
            lines.push("")
          }
          lines.push("处理：停止调度循环，把以上内容**原文**回传 Main。**禁止**绕过 coordinator_tick 直接派发任务。")
        }
        releaseCoordinatorLease(execution, leaseOwner)
      }

      return {
        title:
          blockedCount > 0
            ? `coordinator_tick: ${actions.length} actions · ${blockedCount} blocked`
            : `coordinator_tick: ${actions.length} actions`,
        metadata: {
          actions: actions.length,
          readyTasks: readyTasks.length,
          transitions,
          escalations: escalations.length,
          stalled,
          resumed,
        },
        output: lines.join("\n"),
      } satisfies CoordinatorTickResult
    }),
  )
}

export const CoordinatorTickTool = Tool.define(
  "coordinator_tick",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    return {
      description: [
        "确定性调度引擎：自动从后台任务注册表按派发凭据取回结果（无需转抄），处理状态转换，",
        "找出下一批可调度的任务（DAG 入度=0），返回结构化行动清单。",
        "领域无关：证据门禁按任务的 verification_mode，产出/审查提示词运行时注入 domain 知识库。",
      ].join(""),
      parameters: TickParams,
      execute: (params: Schema.Schema.Type<typeof TickParams>, ctx: Tool.Context<TickMetadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const execution =
            ctx.extra?.coordinatorProgrammatic === true && params.execution_id
              ? getCoordinatorExecution(instance.directory, params.execution_id)
              : resolveCoordinatorExecution(instance.directory, ctx.sessionID)
          if (!execution) {
            return {
              title: "coordinator_tick",
              metadata: {} as TickMetadata,
              output: "当前会话没有绑定执行实例。先由 Main 调用 coordinator_execution，再发布任务图。",
            }
          }
          return yield* runCoordinatorTick(execution, params, background, coordinatorReactorLeaseOwner(execution.id))
        }),
    } satisfies Tool.DefWithoutID<typeof TickParams, TickMetadata>
  }),
)
