import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { BackgroundJob } from "@/background/job"
import { loadDomainProfile, getModeGate, isValidVerificationMode, type VerificationMode } from "./domain-profile"
import {
  captureOutputBaseline,
  artifactOutputDirectory,
  artifactOutputPaths,
  expandOutputs,
  outputsChangedSinceBaseline,
  outputsOverlap,
  verifyDeclaredOutputs,
} from "./coordinator-workspace"
import {
  hasSuccessfulExecution,
  readToolExecutions,
  unexpectedProjectWrites,
  verificationCoversOutputs,
  SHELL_TOOLS,
  WEB_TOOLS,
  type ToolExecutionIdentity,
  type ToolExecution,
} from "./coordinator-evidence"
import {
  commitTaskArtifact,
  attachCoordinatorExecution,
  clearPhaseDispatch,
  coordinatorReactorLeaseOwner,
  coordinatorSessionJob,
  createCoordinatorExecution,
  DISPATCH_GRACE_MS,
  effectiveTaskWorkdir,
  estimateTaskGraphCost,
  finishCoordinatorJob,
  getCoordinatorExecution,
  heartbeatCoordinatorJob,
  issuePhaseDispatch,
  issueTaskDispatch,
  importLegacyCoordinatorExecution,
  listCoordinatorExecutions,
  listCoordinatorDispatchActions,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  observePhaseDispatch,
  observeTaskDispatch,
  parkTaskForQuiesce,
  pauseCoordinatorExecution,
  phaseDispatch,
  phaseApprovalFingerprint,
  publishTaskGraph,
  readTaskGraph,
  readTaskGraphSnapshot,
  readCoordinatorAttempt,
  readCoordinatorEvents,
  readCoordinatorInspectionCache,
  readCoordinatorReviewDecision,
  readTaskRuntime,
  releaseCoordinatorLease,
  resolveCoordinatorExecution,
  runtimeGraphConflicts,
  setPhaseSatisfied,
  setTaskBlocked,
  setTaskCachedReviewPassed,
  setTaskCompleted,
  setTaskGatesOnlyCompleted,
  setTaskInvalidSpecBlocked,
  setTaskWaiting,
  stripLegacyRuntime,
  taskBlockedReason,
  taskDispatch,
  taskSpecHash,
  taskArtifactRevision,
  taskPublicStatus,
  taskGraphPath,
  taskGraphHash,
  useCoordinatorExecution,
  validateTaskGraph,
  writeTaskRuntime,
  writeTaskGraph,
  writeCoordinatorInspectionCache,
  withCoordinatorLock,
  withCoordinatorProcessLock,
  type PublicTaskStatus,
  type TaskGraph,
  type TaskGraphTask,
  type TaskBlockCode,
  type TaskRuntime,
  type PhaseRuntime,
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
import { taskContextInputs, buildTaskContextCapsule, persistReviewFeedback } from "./coordinator-context"
import { DEFAULT_MAX_CONCURRENCY, MAX_CONCURRENCY_CAP } from "@stodex-ai/workflow-engine"
import { PathContainment } from "@stodex-ai/core/util/path-containment"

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
    description:
      "Short English Workflow name in lowercase kebab-case, e.g. bilibili-recsys-design. Use description for the task summary. This name is display metadata, not the execution_id or a path.",
  }),
  description: Schema.optional(Schema.String).annotate({
    description: "Independent one-sentence Workflow summary in Chinese or English according to the conversation.",
  }),
  max_concurrency: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_CONCURRENCY_CAP })),
  ).annotate({
    description: `Maximum concurrent agent calls for this Static Workflow, from 1 to ${MAX_CONCURRENCY_CAP}. Defaults to ${DEFAULT_MAX_CONCURRENCY}.`,
  }),
})

type ExecutionMetadata = { executionID?: string; directory?: string; created?: boolean }

export const CoordinatorExecutionTool = Tool.define(
  "coordinator_execution",
  Effect.succeed({
    description:
      "Static Workflow creation entry point. It only creates or resolves an isolated execution and never launches hidden background work. After each new execution, the host must make a visible task call with subagent_type=coordinator and the exact execution_id. Use this—not the Dynamic JavaScript workflow tool—when the user explicitly requests Static Workflow.",
    parameters: ExecutionParams,
    execute: (params: Schema.Schema.Type<typeof ExecutionParams>, ctx: Tool.Context<ExecutionMetadata>) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const mode = params.mode ?? "ensure"
        const current = resolveCoordinatorExecution(instance.directory, ctx.sessionID)
        if (mode === "list") {
          const executions = listCoordinatorExecutions(instance.directory, ctx.sessionID)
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
            title: `coordinator_execution: ${execution.label ?? "Static Workflow"}`,
            metadata: {
              executionID: execution.id,
              directory: execution.directory,
              created: false,
            } as ExecutionMetadata,
            output: [
              `工作流：${execution.label ?? "Static Workflow"}`,
              `execution_id: ${execution.id}（仅供工具调用）`,
              `产物根目录：${execution.directory}`,
              "状态：已恢复历史绑定",
            ].join("\n"),
          }
        }
        if (mode === "attach") {
          if (!params.execution_id) throw new Error("mode=attach requires execution_id")
          const execution = attachCoordinatorExecution(instance.directory, ctx.sessionID, params.execution_id)
          return {
            title: `coordinator_execution: ${execution.label ?? "Static Workflow"}`,
            metadata: {
              executionID: execution.id,
              directory: execution.directory,
              created: false,
            } as ExecutionMetadata,
            output: [
              `工作流：${execution.label ?? "Static Workflow"}`,
              `execution_id: ${execution.id}（仅供工具调用）`,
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
            description: params.description,
            allow_parallel: params.allow_parallel,
            start_paused: true,
            max_concurrency: params.max_concurrency,
          })
          return {
            title: `coordinator_execution: ${execution.label ?? "Static Workflow"}`,
            metadata: { executionID: execution.id, directory: execution.directory, created: true } as ExecutionMetadata,
            output: [
              `工作流：${execution.label ?? "Static Workflow"}`,
              `execution_id: ${execution.id}（仅供工具调用）`,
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
          description: params.description,
          allow_parallel: params.allow_parallel,
          start_paused: true,
          review_protocol: "structured",
          context_protocol: "capsule_v1",
          max_concurrency: params.max_concurrency,
        })
        const created = !current || current.id !== execution.id
        return {
          title: `coordinator_execution: ${execution.label ?? "Static Workflow"}`,
          metadata: {
            executionID: execution.id,
            directory: execution.directory,
            created,
          } as ExecutionMetadata,
          output: [
            `工作流：${execution.label ?? "Static Workflow"}`,
            `execution_id: ${execution.id}（仅供工具调用；回复用户时使用工作流名称）`,
            `产物根目录：${execution.directory}`,
            `状态：${created ? "已创建并绑定当前会话" : "沿用当前会话绑定"}`,
            `并发上限：${execution.max_concurrency}`,
            ...(created
              ? [
                  "执行初始为 paused（硬确认门闸）：规划与蓝图发布都不会触发执行，" +
                    '用户确认蓝图后用 coordinator_control({action:"resume"}) 启动调度。',
                  `下一步必须通过可见的 task({ subagent_type: "coordinator", execution_id: "${execution.id}", ... }) 工具调用，为该 execution 单独启动 coordinator。不得把多个 execution 合并给一个 coordinator，也不得绕过 task 工具隐藏启动。`,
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
        if (!params.source) {
          const current = readTaskGraphSnapshot(execution)
          return {
            title: `coordinator_graph: ${execution.label ?? "Static Workflow"}`,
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
        const source = fs.realpathSync(path.resolve(instance.directory, params.source))
        const projectDirectory = fs.realpathSync(execution.project_directory)
        const executionDirectory = fs.realpathSync(execution.directory)
        const outsideProject = !PathContainment.contains(projectDirectory, source)
        const anotherExecution =
          PathContainment.contains(path.join(projectDirectory, ".stodex", "executions"), source) &&
          !PathContainment.contains(path.join(executionDirectory, "plan"), source)
        if (outsideProject || anotherExecution) {
          throw new Error("Graph source must be inside the project and cannot read another execution")
        }
        const graph = JSON.parse(fs.readFileSync(source, "utf-8")) as TaskGraph
        const published = publishTaskGraph(execution, graph, params.expected_revision, "user")
        const cost = estimateTaskGraphCost(graph)
        return {
          title: `coordinator_graph: revision ${published.revision}`,
          metadata: { revision: published.revision, graphHash: published.graph_hash },
          output: [
            `execution_id: ${execution.id}`,
            `revision: ${published.revision}`,
            `graph_hash: ${published.graph_hash}`,
            `canonical_path: ${taskGraphPath(execution)}`,
            `estimated_cost: workers=${cost.expected_workers}, reviewers=${cost.expected_reviewers}, dispatches=${cost.projected_dispatches}, max_phase_tasks=${cost.max_phase_tasks}`,
            `review_tiers: gates_only=${cost.review_tiers.gates_only}, light=${cost.review_tiers.light}, full=${cost.review_tiers.full}`,
            ...cost.phase_only_waits
              .slice(0, 8)
              .map(
                (wait) =>
                  `phase_only_wait: ${wait.task_id} waits for ${wait.waits_for.slice(0, 8).join(", ")}${wait.waits_for.length > 8 ? ` (+${wait.waits_for.length - 8})` : ""}; review phase grouping, preserve real dependencies`,
              ),
            ...(cost.warnings.length > 0
              ? [
                  `cost_warning: ${cost.warnings.join("；")}`,
                  `cost_justification: ${graph.cost_justification?.trim() || "未填写（发布已保留；检查任务粒度、审查档位和阶段分组，不要为减少派发数合并成长任务）"}`,
                ]
              : []),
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
        "Diagnostic-only blocking wait for Static Workflow. Normal Static Workflow execution is background-owned: after coordinator_control resume, yield control to the user and use /workflow for progress instead of waiting or polling.",
        "When explicitly needed for diagnosis, waits until any in-flight dispatch (tracked by dispatch keys in task-graph.json) finishes, then tells you to call coordinator_tick.",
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
            }
            const count = (status: PublicTaskStatus) =>
              tasks.filter((task) => taskPublicStatus(task.runtime) === status).length
            lines.push(
              `## 任务运行进度（task-runtime）：完成 ${count("completed")}/${graph.tasks.length} · 运行 ${count("running")} · 等待容量 ${waitingCapacity.size} · 审查中 ${count("pending_review")} · 待调度 ${count("pending")} · 阻塞 ${count("blocked")}${count("cancelled") > 0 ? ` · 已取消 ${count("cancelled")}` : ""}`,
            )
            for (const task of tasks) {
              const status = taskPublicStatus(task.runtime)
              const dispatch = taskDispatch(task.runtime)
              lines.push(
                `- ${icon[status] ?? "❓"} ${task.id} — ${task.title}（${waitingCapacity.has(dispatch?.key ?? "") ? "waiting_capacity" : task.runtime.state.kind}${task.runtime.state.kind === "blocked" && task.runtime.state.code ? `，类型：${task.runtime.state.code}` : ""}${task.runtime.retry_count ? `，返工 ${task.runtime.retry_count} 次` : ""}${task.runtime.review_escalated ? "，审查升格 full" : ""}${dispatch ? `，在途凭据 ${dispatch.key}` : ""}${taskBlockedReason(task.runtime) ? `，原因：${taskBlockedReason(task.runtime)?.slice(0, 160).replace(/\n/g, " ")}` : ""}）`,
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

          const usage = listCoordinatorJobUsage(execution)
          if (usage.length > 0) {
            const firstProfiles = usage
              .map((item) => item.context_profile[0])
              .filter(
                (profile): profile is { components: Record<string, number> } =>
                  typeof profile === "object" &&
                  profile !== null &&
                  "components" in profile &&
                  typeof profile.components === "object" &&
                  profile.components !== null,
              )
            const sum = (key: string) =>
              firstProfiles.reduce((total, profile) => total + (profile.components[key] ?? 0), 0)
            const average = (key: string) => Math.round(sum(key) / Math.max(1, firstProfiles.length))
            lines.push(
              "",
              `## Token / 工具成本（${usage.length} 个已落账 job）`,
              `- 模型轮次 ${usage.reduce((total, item) => total + item.model_turns, 0)}；input ${usage.reduce((total, item) => total + item.tokens_input, 0)}；output ${usage.reduce((total, item) => total + item.tokens_output, 0)}；cache read ${usage.reduce((total, item) => total + item.tokens_cache_read, 0)}`,
              `- 工具调用 ${usage.reduce((total, item) => total + item.tool_calls, 0)}；read ${usage.reduce((total, item) => total + item.read_calls, 0)} 次 / ${usage.reduce((total, item) => total + item.read_bytes, 0)} bytes`,
              ...(firstProfiles.length > 0
                ? [
                    `- 首轮上下文均值：agent ${average("agent_prompt")} + environment ${average("environment")} + repo instructions ${average("instructions")} + MCP ${average("mcp_instructions")} + skills ${average("skills")} + history ${average("messages")} + tool schema ${average("tool_schema")} tokens`,
                  ]
                : []),
            )
          }

          // 调度错误必须持久可见：issued 只表示凭据已签发，不代表 dispatcher 已成功创建后台任务。
          const coordinatorEvents = readCoordinatorEvents(execution)
          const tickError = coordinatorEvents.filter((event) => event.type === "tick_error").at(-1)
          if (tickError && Date.now() - tickError.created_at < 15 * 60_000) {
            const detail = String(tickError.payload.error ?? "未知 tick 错误")
            lines.push("")
            lines.push(`## 🛑 调度引擎最近一次 tick 报错（${new Date(tickError.created_at).toISOString()}）`)
            lines.push(detail.slice(0, 400))
            lines.push("任务长期停滞多半源于此。请把该错误如实报给用户，不要盲目 cancel 或重派。")
          }
          const dispatchError = coordinatorEvents.filter((event) => event.type === "dispatch_error").at(-1)
          if (dispatchError && Date.now() - dispatchError.created_at < 15 * 60_000) {
            lines.push("")
            lines.push(`## 🛑 最近一次派发错误（${new Date(dispatchError.created_at).toISOString()}）`)
            lines.push(
              `凭据 ${String(dispatchError.payload.dispatch_key ?? "未知")} · 任务 ${String(dispatchError.payload.task_id ?? "未知")} · 连续计数 ${String(dispatchError.payload.count ?? 1)}`,
            )
            lines.push(String(dispatchError.payload.error ?? "未知派发错误").slice(0, 400))
            lines.push("该任务可能仍显示 issued，但尚未被后台任务领取。不要盲目 cancel、手动派发或改任务图。")
          }

          // 收工判据（代码推导，非模型判断）：宣布"完成"的唯一依据；paused/cancelled 单列，不与完成混淆
          const runningJobsCount = jobs.filter((j) => j.status === "running").length
          const unfinished = tasks.filter((task) => {
            const status = taskPublicStatus(task.runtime)
            return status !== "completed" && status !== "cancelled"
          })
          const phaseInFlightCount =
            graph && runtime
              ? (graph.phases ?? []).filter((phase) => {
                  const phaseRuntime = runtime.phases[String(phase.id)]
                  return phaseRuntime && phaseDispatch(phaseRuntime) !== undefined
                }).length
              : 0
          lines.push("")
          if (execution.status === "cancelled") {
            lines.push("## 🚫 执行已取消（终态）：不是完成。向用户说明已按要求终止，产物目录仅供查阅。")
          } else if (execution.status === "paused" || execution.status === "pausing") {
            lines.push(
              `## ⏸ 执行${execution.status === "paused" ? "已暂停" : "正在静默"}：不得宣布完成。改蓝图后用 coordinator_control({action:"resume"}) 恢复。`,
            )
          } else if (execution.status === "cancelling") {
            lines.push("## 🚫 执行取消中：等 Reactor 终止全部在途 job 后进入 cancelled。")
          } else if (
            tasks.some((task) => taskPublicStatus(task.runtime) === "completed") &&
            unfinished.length === 0 && runningJobsCount === 0 && phaseInFlightCount === 0
          ) {
            lines.push("## ✅ 可以收工：任务图无未完成项，且无运行中的后台任务。")
          } else {
            lines.push("## ⛔ 不得宣布完成")
            if (!graph?.tasks.length) lines.push("- 尚无已发布的任务图")
            if (tasks.length > 0 && tasks.every((task) => taskPublicStatus(task.runtime) === "cancelled"))
              lines.push("- 所有任务均已取消，没有已完成的交付")
            if (unfinished.length > 0) {
              lines.push(
                `- 任务图未完成：${unfinished.map((task) => `${task.id}(${task.runtime.state.kind})`).join("、")}`,
              )
            }
            if (runningJobsCount > 0) lines.push(`- 仍有 ${runningJobsCount} 个后台任务在运行`)
            if (phaseInFlightCount > 0) lines.push(`- 仍有 ${phaseInFlightCount} 个里程碑审查在途`)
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

const SHELL_WORKDIR_CONTRACT = "Shell 未显式传 workdir 时使用任务工作目录；显式传相对 workdir 时始终以项目根目录解析。"

function jobEvidenceIdentity(
  execution: CoordinatorExecution,
  dispatchKey: string,
  jobID: string,
  specHash?: string,
): ToolExecutionIdentity {
  return {
    executionID: execution.id,
    dispatchKey,
    jobID,
    ...(specHash ? { specHash } : {}),
  }
}

function workerEvidenceIdentity(task: ScheduledTask, execution: CoordinatorExecution) {
  const jobID = task.runtime.artifact_job_id
  if (!jobID) return
  const job = coordinatorSessionJob(execution.project_directory, jobID)
  if (!job || job.execution_id !== execution.id || job.task_id !== task.id || job.role !== "worker") return
  return jobEvidenceIdentity(execution, job.dispatch_key, jobID, task.runtime.artifact_spec_hash)
}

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

/** Status lines may use Markdown emphasis; mentions inside prose are not signals. */
export function parseBlockedSignal(text: string): boolean {
  return /^\s*(?:[-*]\s+)?(?:\*\*|__|`)*状态(?:\*\*|__|`)*\s*[:：]\s*(?:\*\*|__|`)*blocked(?=(?:\*\*|__|`)*(?:$|[\s—–:：,，.。;；(（]))/im.test(text)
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
    if (
      t.review_mode !== undefined &&
      t.review_mode !== "gates_only" &&
      t.review_mode !== "light" &&
      t.review_mode !== "full"
    ) {
      fixes.push(`${t.id}: review_mode「${t.review_mode}」非法，已清除（按 light 兜底）`)
      t.review_mode = undefined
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
  return [...FALLBACK_STRONG_CN, ...FALLBACK_STRONG_EN].filter((kw) => fallbackOccurrences(text, kw).length > 0)
}

function detectContextualFallback(text: string): string[] {
  const completions = COMPLETION_MARKERS.flatMap((marker) =>
    [...text.matchAll(new RegExp(marker, "gi"))].map((match) => match.index),
  )
  if (completions.length === 0) return []
  return [...FALLBACK_SOFT_CN, ...FALLBACK_SOFT_EN].filter((kw) =>
    fallbackOccurrences(text, kw).some((index) => completions.some((completion) => Math.abs(index - completion) < 300)),
  )
}

function fallbackOccurrences(text: string, keyword: string): number[] {
  return [...text.matchAll(new RegExp(keyword, "gi"))].flatMap((match) => {
    const before =
      text
        .slice(Math.max(0, match.index - 300), match.index)
        .split(/[。！？；\n.!?;，,]|但是|然而|\b(?:but|however)\b/i)
        .at(-1) ?? ""
    const after = text.slice(match.index + keyword.length, match.index + keyword.length + 300)
    // 只排除直接修饰本次关键词的未采用/已整改陈述，不能用一句否定掩盖后面的真实降级。
    const resolved = before.match(
      /(?:(?:未(?:曾)?|没有|并未|不曾|不再|不)(?:采用|使用|采取|依赖|引入)|(?:已(?:经)?|现已)(?:彻底|完全)?(?:移除|删除|清除|去掉|替换|淘汰)(?:了)?)(?:任何|所谓的?|这些|这种|该|上述|旧的?|原有的?)?[\s“「『"'`]*$|\b(?:(?:did\s+not|does\s+not|do\s+not|never|no\s+longer|didn't|doesn't|don't)(?:\s+(?:use|adopt|rely\s+on))?|without(?:\s+(?:using|adopting))?|(?:removed|eliminated|replaced|deleted|cleared))(?:\s+(?:the|a|an|any|this|that|old|previous|existing))*[\s“「『"'`]*$/i,
    )
    const resolvedAfter = after.match(
      /^[\s”」』"'`]*(?:(?:已(?:经)?(?:被)?(?:彻底)?(?:移除|删除|清除|去掉|替换|淘汰)|(?:不再|未被)(?:使用|采用))(?:了)?(?=$|[，。；！？\s])|(?:has\s+been|was|is)\s+(?:removed|eliminated|replaced|deleted|cleared)\b|(?:is|was)\s+(?:not|no\s+longer)\s+(?:used|adopted)\b)/i,
    )
    if (!resolved && !resolvedAfter) return [match.index]
    // 尚未整改、将来整改和条件句均不代表本轮已消除降级；仍保留原有门禁。
    const qualifier = resolved ? before.slice(0, resolved.index) : before
    if (
      /未|没有|不|并非|无法|是否|将|计划|准备|打算|希望|要求|如果|等到|等待|预计|可能|待|要|需|以后|后续|未来|今后|稍后|下次|明天|\b(?:not|never|no|without|will|would|could|should|may|might|must|plan(?:ned|ning)?|intend(?:ed|ing)?|hope|if|when|once|tomorrow|next)\b|n't\b/i.test(
        qualifier,
      ) ||
      /^[^。！；\n.!;]*[？?]/.test(after)
    )
      return [match.index]
    return []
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
  requiresRecommit?: boolean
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

/** 交接摘要文件路径：任务每次过闸落盘 worker 最终回复，下游派发时注入其节选。 */
function handoffPath(executionDir: string, taskID: string): string {
  return path.join(artifactDir(executionDir, taskID), "handoff.md")
}

function readTaskHandoff(executionDir: string, taskID: string): string | undefined {
  try {
    const text = fs.readFileSync(handoffPath(executionDir, taskID), "utf-8").trim()
    return text || undefined
  } catch {
    return undefined
  }
}

/**
 * 落盘交接摘要：worker 最终回复的格式被 worker.txt 约束为「摘要+产物清单+证据摘录」，
 * 是天然的交接文档，此前却只进 SQLite、从未传给任何下游——下游 worker 只拿到裸文件路径，
 * 只能整文件重读上游代码自己反推决策（慢、费 token、且容易理解偏，上游的取舍/约定全部丢失）。
 * 每次过闸就地覆盖：任务 completed 时磁盘上留的必然是**过审那个 attempt** 的摘要。
 */
function writeTaskHandoff(executionDir: string, task: ScheduledTask, text: string) {
  try {
    const directory = taskArtifactDir(executionDir, task)
    fs.mkdirSync(directory, { recursive: true })
    const staged = path.join(directory, `.handoff.${ulid().toLowerCase()}.tmp`)
    fs.writeFileSync(staged, (text || "").trim() || "（worker 未提供文字摘要）", "utf-8")
    fs.renameSync(staged, handoffPath(executionDir, task.id))
  } catch {
    /* 交接摘要是增益材料：写失败退回旧行为（下游只见文件路径），不阻塞任务 */
  }
}

/** 注入下游提示词的交接摘要节选：控制 token 成本，完整版留在 handoff 文件里按需读。 */
function handoffExcerpt(text: string, limit = 800, omitted = "…（已截断，需要更多细节 read 完整版）"): string[] {
  const body = text.length > limit ? `${text.slice(0, limit)}\n${omitted}` : text
  return body.split("\n").map((line) => `    > ${line}`)
}

function milestoneReport(execution: CoordinatorExecution, phaseID: number, report: string, limit: number, review: PhaseRuntime, startedAt?: number) {
  const plan = path.join(execution.directory, "plan")
  const original = path.join(plan, `milestone-review-phase-${phaseID}.md`)
  const source = review.review_report?.path ?? original
  fs.mkdirSync(plan, { recursive: true })
  if (fs.realpathSync(plan) !== path.join(fs.realpathSync(execution.directory), "plan"))
    throw new Error("Milestone report directory must remain inside its execution")
  const stat = fs.lstatSync(source, { throwIfNoEntry: false })
  const safe = stat?.isFile() && stat.size <= 10 * 1024 * 1024 &&
    path.dirname(source) === plan && fs.realpathSync(source) === path.join(fs.realpathSync(plan), path.basename(source))
  const full = stat && safe && (review.review_report || (startedAt !== undefined && stat.mtimeMs >= startedAt))
    ? fs.readFileSync(source, "utf-8") : undefined
  if (review.review_report && (!full || createHash("sha256").update(full).digest("hex") !== review.review_report.sha256))
    return { text: "", lines: ["顾问报告快照缺失或校验失败；不能据此确认问题已解决。", ...handoffExcerpt(report, limit)] }
  report = full ?? report
  const sha256 = createHash("sha256").update(report).digest("hex")
  const file = path.join(execution.directory, "plan", `milestone-review-phase-${phaseID}-${sha256}.md`)
  writeReportSnapshot(file, report)
  review.review_report ??= { path: file, sha256, source: full === undefined ? "reply" : "file" }
  const lines = report.split("\n")
  const readable = lines.some((line) => line.length > 1500)
    ? path.join(execution.directory, "plan", `milestone-review-phase-${phaseID}-${sha256}-readable.md`)
    : undefined
  if (readable) {
    // Read truncates individual lines at 2000 characters. Preserve the original
    // and insert only newlines in a copy, without splitting Unicode code points.
    writeReportSnapshot(
      readable,
      lines
        .flatMap((line) => {
          if (line.length <= 1500) return [line]
          const characters = Array.from(line)
          return Array.from({ length: Math.ceil(characters.length / 750) }, (_, index) =>
            characters.slice(index * 750, (index + 1) * 750).join(""),
          )
        })
        .join("\n"),
    )
  }
  return { text: report, lines: [
    review.review_report.source === "file" ? `完整顾问报告：${file}` : `顾问回复完整记录（未提供独立报告文件）：${file}`,
    ...(readable ? [`阅读副本（仅为超长行增加换行，未删改正文）：${readable}`] : []),
    ...(report.length > limit
      ? [
          `以下仅为报告摘录；汇报具体问题前，必须用 read 按页读完上述${readable ? "阅读副本" : "完整报告"}。省略的风险不能视为已解决。`,
          ...handoffExcerpt(report, limit, "…（剩余顾问意见保存在上述完整报告中）"),
        ]
      : ["顾问报告全文：", ...handoffExcerpt(report, limit)]),
  ] }
}

function writeReportSnapshot(file: string, text: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) {
    fs.writeFileSync(file, text, { encoding: "utf-8", flag: "wx" })
    return
  }
  if (!stat.isFile() || stat.isSymbolicLink() || fs.readFileSync(file, "utf-8") !== text)
    throw new Error("Milestone report snapshot already exists with different content")
}

function buildWorkerPrompt(
  task: ScheduledTask,
  worktree: string,
  executionDir: string,
  taskMap: Map<string, ScheduledTask>,
  execution: CoordinatorExecution,
  stage: "production" | "verification" = "production",
): string {
  const scratch = path.join(taskArtifactDir(executionDir, task), "scratch")
  fs.mkdirSync(scratch, { recursive: true })
  const factualRequirement = task.verification_mode === "factual_verification"
    ? "资料查询必须通过 webfetch 或 websearch 留下成功的运行时记录；shell/curl 的输出不能替代资料查询门禁。后续返工仍须满足同一要求。"
    : ""
  if (execution.context_protocol === "capsule_v1") {
    const mode: VerificationMode = task.verification_mode ?? "human_judgment"
    const capsule = buildTaskContextCapsule({
      execution,
      task,
      runtime: task.runtime,
      taskMap,
      role: "worker",
      spec_hash: taskSpecHash(task),
      inlineContract: process.env.STODEX_EXPERIMENTAL_INLINE_TASK_CONTRACT === "1",
      referenceArtifacts: process.env.STODEX_EXPERIMENTAL_REFERENCE_ARTIFACTS === "1",
    })
    const factual = mode === "factual_verification"
    return [
      `<!--coordinator-tool-profile:${stage === "verification" ? "verification" : "worker"}${factual ? "_factual" : "_code"}-->`,
      `## ${stage === "verification" ? "验证补证" : "生产任务"}：${task.title}`,
      `项目根目录：${worktree}`,
      stage === "verification"
        ? "产物已经存在。本轮只运行验证并形成运行时证据，禁止修改项目文件。"
        : "直接完成任务。大型或多文件产物必须按可独立恢复、可独立验证的小批次落盘；每批写入完成并验证后再继续，禁止把整份交付物塞进一次超长 apply_patch。",
      SHELL_WORKDIR_CONTRACT,
      `临时脚本、下载和中间文件使用任务临时目录：${scratch}。不要使用系统 TEMP/TMP 根目录或用户目录；该路径位于当前项目执行范围内。`,
      factualRequirement,
      ...(task.artifact_outputs?.length ? [`必须验收的内部报告根目录：${path.join(taskArtifactDir(executionDir, task), "deliverables")}；文件：${task.artifact_outputs.join("、")}`] : []),
      capsule.artifact_delivery === "on-demand"
        ? "Follow the requirements in TaskContextCapsule. Artifact contents are loaded on demand: allowed_paths is a bounded file index, not source content or verification evidence. context_scope preserves the complete allowed declarations when the index is truncated. Batch needed text files or line ranges with coordinator_context_fetch; continue reading when results are incomplete. Inspect binary artifacts with an appropriate file tool."
        : "优先使用下面的 TaskContextCapsule；只有缺少完成任务所必需的细节时，才调用 coordinator_context_fetch 批量获取。allowed_paths 仅为有界索引，context_scope 保存完整的允许读取声明。",
      capsule.task_contract_path
        ? `任务规格因上下文预算只显示摘要。开始执行前必须用 read 读取完整任务契约：${capsule.task_contract_path}。不得把摘要当作全部要求。`
        : "",
      task.runtime.clarification ? `人工补充：${task.runtime.clarification}` : "",
      mode === "human_judgment"
        ? `必须写人工核对说明：${path.join(taskArtifactDir(executionDir, task), "evidence", "evidence.md")}`
        : `验证命令、退出码和输出由系统自动采集。完整任务规格或领域规则未要求书面材料时，不必另建、寻找或检查 evidence.md；在最终交接中如实概括已执行的验证即可。若明确要求附加证据文件，写入：${path.join(taskArtifactDir(executionDir, task), "evidence")}`,
      "最终回复只给摘要、产物清单、证据摘录和状态，不要粘贴文件全文。",
      "",
      "### TaskContextCapsule",
      JSON.stringify(capsule),
    ]
      .filter(Boolean)
      .join("\n")
  }
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 生产任务：${task.title}`)
  lines.push(`资产类型：${task.type}`)
  lines.push(`验证方式：${gate.label}（${mode}）`)
  if (factualRequirement) lines.push(factualRequirement)
  if (task.domain_ref) {
    lines.push(
      `领域：${domain?.display_name ?? task.domain_ref}${domain ? "" : "（⚠️ 未找到该领域知识库，按通用流程生产）"}`,
    )
  }
  lines.push("")
  lines.push("### 项目路径契约（权威）")
  lines.push(`- 唯一项目根目录：${worktree}`)
  lines.push(`- Shell 默认工作目录：${path.resolve(worktree, effectiveTaskWorkdir(task))}`)
  lines.push(`- ${SHELL_WORKDIR_CONTRACT}`)
  lines.push(
    "- outputs 始终相对项目根，是必须验收的主产物，不是工作目录内全部可写文件的白名单；所有项目写入必须留在任务工作目录内。",
  )
  lines.push("")
  if (task.description) {
    lines.push("### 说明")
    lines.push(task.description)
    lines.push("")
  }
  if (task.prompt) {
    lines.push("### 具体操作")
    lines.push(task.prompt)
    lines.push("")
  }
  if (task.runtime.clarification) {
    lines.push("### 人工补充说明（结合当前规格执行）")
    lines.push(task.runtime.clarification)
    lines.push("")
  }
  const depIds = getDependencyIds(task)
  if (taskContextInputs(task) !== undefined) {
    lines.push("### 独立输入合同：不自动提供上游产物或交接摘要。按任务文字规定的输入范围读取；显式声明的输入如下")
    for (const input of taskContextInputs(task) ?? []) lines.push(`- ${path.join(worktree, input)}`)
  }
  if (depIds.length > 0 && taskContextInputs(task) === undefined) {
    lines.push("### 上游任务与产物（先读交接摘要，再按需 read 文件）")
    lines.push("每个上游任务附其 worker 的交接摘要（做了什么、关键决策、产物清单）；交付物在**项目真实路径**上。")
    lines.push("先读摘要建立上下文（接口/格式/约定以摘要声明的为准），再按需 read 具体文件，不要无摘要式整文件反推。")
    for (const dependencyID of depIds) {
      const dependency = taskMap.get(dependencyID)
      // 去沙箱化后交付物在项目真实路径（dependency.outputs），不在执行实例 artifact 目录——
      // 后者只放 evidence/scratch/manifest/handoff。列真实产物文件，让 worker 读得到上游。
      const depOutputs = dependency?.outputs ?? []
      lines.push(`- ${dependencyID}${dependency?.title ? `（${dependency.title}）` : ""}：`)
      // 交接摘要：上游过闸时落盘的 worker 自述。老执行/被绕过状态机推进的任务可能没有 → 退回只列路径
      const handoff = readTaskHandoff(executionDir, dependencyID)
      if (handoff) {
        lines.push(`    交接摘要（完整版：${handoffPath(executionDir, dependencyID)}）：`)
        lines.push(...handoffExcerpt(handoff))
      }
      if (depOutputs.length > 0) {
        lines.push("    交付物（直接 read）：")
        for (const out of depOutputs) lines.push(`    - ${path.join(worktree, out)}`)
      } else {
        // 依赖不产出项目文件（纯分析/调研）：交接摘要就是主要交付；验证证据在执行实例内供查证
        lines.push(`    （无项目产物）验证证据：${path.join(artifactDir(executionDir, dependencyID), "evidence")}`)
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
  for (const output of task.artifact_outputs ?? []) lines.push(`- 必须验收的内部报告：${path.join(dir, "deliverables", output)}`)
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
  taskMap: Map<string, ScheduledTask>,
  execution: CoordinatorExecution,
): string {
  if (execution.context_protocol === "capsule_v1") {
    const tier = effectiveReviewMode(task) === "full" ? "full" : "light"
    const factual = task.verification_mode === "factual_verification"
    const capsule = buildTaskContextCapsule({
      execution,
      task,
      runtime: task.runtime,
      taskMap,
      role: "reviewer",
      spec_hash: taskSpecHash(task),
      inlineContract: process.env.STODEX_EXPERIMENTAL_INLINE_TASK_CONTRACT === "1",
      referenceArtifacts: tier === "full" && process.env.STODEX_EXPERIMENTAL_REFERENCE_ARTIFACTS === "1",
    })
    return [
      `<!--coordinator-review-mode:${tier}-->`,
      `<!--coordinator-tool-profile:review_${tier}${factual ? "_factual" : ""}-->`,
      `## 审查：${task.title}`,
      capsule.task_contract_path
        ? `任务规格因上下文预算只显示摘要。给出结论前必须用 read 读取完整任务契约：${capsule.task_contract_path}，逐项按完整要求验收。`
        : "",
      tier === "light"
        ? "这是轻审查。优先只根据 TaskContextCapsule 核对；证据不足时提交 insufficient_context，系统会无损升级 full。"
        : capsule.artifact_delivery === "on-demand"
          ? "This is a full review. Follow the capsule requirements. allowed_paths is a bounded file index, not source content or verification evidence. context_scope preserves the complete current-task and direct-upstream output declarations when the index is truncated. Batch the text files or line ranges needed for review with coordinator_context_fetch; continue reading when results are incomplete. Inspect binary artifacts with an appropriate file tool. Read the actual artifacts and run independent verification; never pass based only on the index or the Worker's summary."
          : "这是 full 审查。先使用 capsule；确需更多细节时用 coordinator_context_fetch 批量读取，并独立运行验证。allowed_paths 仅为有界索引，context_scope 保存完整的当前任务和直接上游产物声明。",
      SHELL_WORKDIR_CONTRACT,
      "只按当前任务 outputs 和直接上游契约验收；需要下游产物才能判断时提交 invalid_spec。",
      "human_judgment 任务仍由 reviewer 按当前规格与产物判定 pass 或 fail。",
      `Worker 摘要：${workerResultRef.slice(0, 1200)}`,
      reviewFeedbackGuidance(task),
      "最终调用 coordinator_review_verdict，verdict 可为 pass、fail、invalid_spec、insufficient_context，同时在 report 中提交完整审查报告。成功后即结束本轮，无需再回复。",
      "",
      "### TaskContextCapsule",
      JSON.stringify(capsule),
    ].join("\n")
  }
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 审查：${task.title}`)
  lines.push(reviewFeedbackGuidance(task))
  lines.push(`验证方式：${gate.label}（${mode}）`)
  lines.push(SHELL_WORKDIR_CONTRACT)
  // 分级审查：light 免独立重跑（速度收益的主要来源），full 强制取证且系统会核验运行记录（G3）。
  // gates_only 只会以"升格为 light"的形态到达这里（工具记录缺失时），按 light 措辞。
  lines.push(
    effectiveReviewMode(task) === "full"
      ? `审查档位：full——必须**独立重跑取证**（真的 import/运行/pytest 产物，或亲自核对来源）；只读代码/报告不足以判 PASS，系统会核验你的运行记录${task.runtime.review_escalated ? "。本任务曾返工/审查 FAIL，已被永久升格 full" : ""}。`
      : "审查档位：light——以**阅读核对**为主：逐条对照验收标准与产物本身，不强制独立重跑；发现可疑处应升级为实际运行验证再下结论。",
  )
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
  for (const out of task.artifact_outputs ?? []) lines.push(`- ${path.join(taskArtifactDir(executionDir, task), "deliverables", out)}`)
  lines.push(`验证证据：${path.join(taskArtifactDir(executionDir, task), "evidence")}`)
  lines.push("注意：不要改动这些交付文件——改了其哈希会对不上提交清单，你的审查会被判无效作废。")
  const upstream = (task.dependencies ?? [])
    .map((dependency) => taskMap.get(typeof dependency === "string" ? dependency : dependency.task_id))
    .filter((dependency): dependency is ScheduledTask => dependency !== undefined)
  const downstream = [...taskMap.values()].filter((candidate) => taskDependsOn(candidate, task.id, taskMap))
  lines.push("")
  lines.push("### DAG 验收边界（调度器事实）")
  lines.push(`当前任务只能因自身 outputs 判 FAIL：${(task.outputs ?? []).join("、") || "（无文件产出）"}`)
  lines.push(
    `可作为已存在前提的输入：${(taskContextInputs(task) ?? upstream.flatMap((dependency) => dependency.outputs ?? [])).join("、") || "（无）"}`,
  )
  if (downstream.length > 0) {
    lines.push("以下是尚未由当前任务负责的下游产物；缺失、未接入或导致全量构建失败均不得判当前任务 FAIL：")
    downstream.forEach((candidate) =>
      lines.push(`- ${candidate.id} ${candidate.title}: ${(candidate.outputs ?? []).join("、") || "（无文件产出）"}`),
    )
  }
  lines.push("验收标准若必须依赖上述下游产物才能判断，调用 coordinator_review_verdict 提交 invalid_spec。")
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
  lines.push("")
  lines.push("### 报告提交")
  lines.push("交付物在项目真实路径上，可直接 import/运行/pytest 验证；验证证据与提交清单在执行实例内。")
  lines.push("调度引擎会把当前 dispatch/job 身份与报告一起写入独立 reviews 目录。")
  lines.push("")
  lines.push("### 结论")
  lines.push(
    "最终调用 coordinator_review_verdict 并在 report 中提交完整审查报告：当前任务合格提交 pass，当前产物有缺陷提交 fail，验收规格越界或不可满足提交 invalid_spec。成功后即结束本轮，无需再回复。",
  )
  lines.push("单独一行写「审查结论：PASS」或「审查结论：FAIL」（二选一，不得写成「PASS / FAIL」）")
  return lines.join("\n")
}

function taskDependsOn(task: ScheduledTask, dependencyIDToFind: string, taskMap: Map<string, ScheduledTask>): boolean {
  return (task.dependencies ?? []).some((dependency) => {
    const id = typeof dependency === "string" ? dependency : dependency.task_id
    if (id === dependencyIDToFind) return true
    const upstream = taskMap.get(id)
    return upstream ? taskDependsOn(upstream, dependencyIDToFind, taskMap) : false
  })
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
    ? '(a) 充值后 coordinator_control({action:"resume"}) 恢复，再 coordinator_control({action:"retry_task"}) 重派本任务；(b) 用 /models 换其他模型后同上；(c) coordinator_control({action:"cancel_execution"}) 放弃。'
    : auth
      ? "(a) 修正 stodex.json 中的 Provider 凭据后 resume + retry_task；(b) /models 换模型后同上；(c) cancel_execution 放弃。"
      : "(a) /models 换可用模型后 resume + retry_task；(b) cancel_execution 放弃。"
  return [
    `致命错误（重试无用）：${what}。已暂停整个执行——继续派发只会让每个任务撞同一堵墙。`,
    `错误原文：${text.slice(0, 300)}`,
    `人工处理选项（由 Main 原文呈现给用户选择）：${actions}`,
  ].join("\n")
}

type ReviewTier = "gates_only" | "light" | "full"

/**
 * 分级审查的生效档位（调度器强制，非提示词自觉）：
 * ① 出过质量类失败（review_escalated）→ full——升格不可逆，出过问题不再享受轻审；
 * ② 其余按图声明；省略 = light——默认仍有一双独立的眼睛，只是不强制独立重跑。
 * gates_only 的「工具记录缺失自动按 light 派审」在 ingestWorker 决策点处理（那里才读得到记录）。
 */
function effectiveReviewMode(task: ScheduledTask): ReviewTier {
  if (task.runtime.review_escalated === true) return "full"
  if (task.runtime.review_context_escalated === true) return "full"
  return task.review_mode ?? "light"
}

/** 记一笔跨轮失败履历（最近 5 条）。必须在构建返工提示词**之前**调用，本次失败才会进上文。 */
function recordTaskFailure(
  task: ScheduledTask,
  kind: string,
  detail: string,
  report?: NonNullable<TaskRuntime["failure_history"]>[number]["report"],
) {
  const history = (task.runtime.failure_history ??= [])
  history.push({ at: Date.now(), kind, detail: detail.slice(0, 500), ...(report ? { report } : {}) })
  if (history.length > 5) history.splice(0, history.length - 5)
  // 质量类失败 → 审查分级永久升格 full（不可逆）。致命错误是环境问题（没钱/凭据/模型下线），
  // 不是质量信号，不升格——否则充值后 retry，一个只撞过账单墙的任务也被钉在最重档。
  if (kind !== "致命错误") task.runtime.review_escalated = true
}

function reviewFeedbackGuidance(task: ScheduledTask) {
  const report = task.runtime.failure_history?.findLast(
    (failure) => failure.report?.spec_hash === taskSpecHash(task),
  )?.report
  if (!report) return ""
  return [
    "### 上次审查的完整问题材料",
    `先用 read 读取完整报告，不能只依据摘要：${report.path}`,
    `报告 SHA-256：${report.sha256}；来源 job：${report.job_id}；dispatch：${report.dispatch_key}。`,
    "报告属于上一份产物，不是本次验收结论。先检查原缺陷及其反例，再按完整当前契约验收，不能只复测旧问题便判定 PASS。",
  ].join("\n")
}

/**
 * Keep the failing evidence across fresh Worker sessions. Quality repairs must
 * rerun the original reproducer; infrastructure retries need changed conditions.
 */
function failureGuidance(task: ScheduledTask): string {
  const history = task.runtime.failure_history ?? []
  if (history.length === 0) return ""
  return [
    "### 已失败的尝试",
    ...history.map((f) => `- [${f.kind}] ${f.detail}`),
    "",
    "### 本轮返工规则",
    "- 代码、产物或验收缺陷：先确认原问题，修复其原因，再重跑原反例、原验证命令和相关回归。修复后使用相同测试命令是必要验证，不是无效重复。不得删测试、放宽标准或只重述完成。",
    "- 证据缺失：实际执行所需验证并保留真实结果，不能只补写成功说明。",
    "- 网络、凭据或工具环境故障：先核实条件是否变化，在现有权限及重试预算内处理；没有可行条件时报告 blocked（单独一行「状态：blocked」）并说明所需条件。禁止不改条件反复执行相同失败操作。",
    "- 说明本轮实际修改和验证结果；不能原样重新提交未修复的产物。",
  ].join("\n")
}

function buildReworkPrompt(task: ScheduledTask, errorInfo: string): string {
  const guidance = failureGuidance(task)
  return [
    `## 返工：${task.title}`,
    "",
    "### 上一轮问题",
    errorInfo.slice(0, 2000),
    reviewFeedbackGuidance(task),
    "",
    ...(guidance ? [guidance, ""] : []),
    "### 要求",
    "1. 逐条修正，不得用「先这样/以后再改/临时方案」等降级措辞蒙混。",
    "2. 重新提供对应验证方式的证据。",
    "3. 直接在项目声明路径上就地覆盖上一次的产物，完整写入本次修正版。",
    `4. 本次为第 ${task.runtime.retry_count} 次返工，剩余 ${(task.constraints?.retry_budget ?? 3) - task.runtime.retry_count} 次机会。`,
  ].join("\n")
}

function checkWorkerEvidence(
  task: ScheduledTask,
  outputText: string,
  worktree: string,
  executionDir: string,
  identity: ToolExecutionIdentity,
): EvidenceGateResult {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  // Gate B0: 真实执行记录门禁。交付物本身由 Gate A（verifyDeclaredOutputs）在项目里核验；
  // evidence.md 只作可选说明，不能代替从子会话工具调用采集的命令与退出码。
  const dir = taskArtifactDir(executionDir, task)
  let evidenceFiles: string[] = []
  try {
    evidenceFiles = artifactFiles(path.join(dir, "evidence"))
  } catch {
    /* 目录不存在 */
  }
  const toolExecutions = readToolExecutions(executionDir, task.id, "worker", identity)
  let trustedModeEvidence = false
  if (mode === "executable_check" || mode === "reproducible_process" || mode === "behavioral_trace") {
    const coverage = verificationCoversOutputs(toolExecutions, {
      worktree,
      outputs: task.outputs ?? [],
      verifiers: task.constraints?.verifiers,
    })
    if (!coverage.ok) {
      return {
        ok: false,
        reason: `缺少覆盖产物的真实执行记录（${coverage.reason ?? "原因未记录"}）`,
        reworkPrompt: [
          `## 补执行验证：${task.title}`,
          coverage.reason ?? "没有覆盖本任务产物的成功执行记录。",
          "请真的运行一遍来验证产物（测试、执行脚本、编译等）；系统从完整子会话采集命令和退出码。",
          "evidence.md 是可选说明，不能替代真实命令。",
        ].join("\n"),
      }
    }
    trustedModeEvidence = true
  }
  if (mode === "factual_verification") {
    if (!hasSuccessfulExecution(toolExecutions, WEB_TOOLS)) {
      return {
        ok: false,
        reason: "事实核查类任务没有任何成功的资料查询记录",
        reworkPrompt: [
          `## 补事实核查证据：${task.title}`,
          "本任务按【事实核查】验证，但完整子会话里没有成功的 webfetch/websearch 调用。",
          "请查询权威来源；evidence.md 是可选说明，不能替代真实查询记录。",
        ].join("\n"),
      }
    }
    trustedModeEvidence = true
  }
  // 没有可采集运行事实的主观任务仍需落盘说明；其余模式以结构化工具记录为信任根。
  if (!trustedModeEvidence && evidenceFiles.length === 0) {
    return {
      ok: false,
      reason: "缺验证说明",
      reworkPrompt: [
        `## 补验证说明：${task.title}`,
        `说明目录不存在或为空：${path.join(dir, "evidence")}`,
        "请把人工核对过程写入 evidence/evidence.md。",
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
  // 未声明证据信号的模式（human_judgment）：模式层没有可自动判定的信号，视为该层无要求——
  // 但**不再豁免整个证据门禁**。此前 human_judgment 会直接跳过，而它
  // 又是 `verification_mode ?? "human_judgment"` 的默认兜底，等于「architect 没分类的任务」
  // 拿到全系统最宽松的处理，不查领域必需证据。
  const hasModeEvidence =
    trustedModeEvidence || gate.evidenceSignals.length === 0 || gate.evidenceSignals.some((re) => re.test(evidenceText))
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
 * 解析审查结论。模板回显「PASS / FAIL」不算结论（负向前瞻排除）；两词并存或都缺 → null（无效报告，退回重审）。
 *
 * 裸词兜底**只允许判 FAIL**，绝不判 PASS：这是全流水线唯一一处散文解析能造成不可逆推进的地方
 * （PASS 会直接把任务判 completed）。错杀的 FAIL 只多花一轮返工/重审，
 * 错放的 PASS 会把没经过有效审查的产物直接交付——代价不对称，规则也必须不对称。
 * PASS 只认规范结论行；报告里散落一句「所有断言 pass」不构成放行依据。
 */
function parseReviewVerdict(text: string): "PASS" | "FAIL" | null {
  const m = text.match(
    /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:审查结论|review\s+verdict|verdict)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__|`)?(PASS|FAIL)(?:\*\*|__|`)?\s*[。.!！]?\s*$/im,
  )
  if (m) return m[1].toUpperCase() as "PASS" | "FAIL"
  const hasPass = /\bPASS\b/i.test(text)
  const hasFail = /\bFAIL\b/i.test(text)
  if (hasFail && !hasPass) return "FAIL"
  return null
}

function checkReviewReport(
  task: ScheduledTask,
  reportText: string,
  worktree: string,
  execution: CoordinatorExecution,
  verdict: "PASS" | "FAIL",
  identity: ToolExecutionIdentity,
  currentProbes?: ToolExecution[],
): ReviewGateResult {
  const artifact = verifyArtifactManifest(task, execution, worktree)
  if (!artifact.ok) return { ok: false, reason: artifact.reason, requiresRecommit: true }
  // G3：独立探测门禁。reviewer 的价值在于**自己动手验一遍**（写小测试跑、或重新查源），
  // 而不是读一遍代码写句 PASS。这里读它自己会话的工具调用记录来核实。
  // 只在判 PASS 时要求——FAIL 不需要探测证据（发现问题本就可能靠阅读）。
  // 分级审查：G3 仅对 full 档强制（light 免独立重跑正是速度收益的来源，质量由
  // "出过问题永久升格 full"补偿）。manifest 完整性校验与领域必含项对所有档位保留——
  // reviewer 改了交付文件照样作废，light 不是免检通道。
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  if (verdict === "PASS" && effectiveReviewMode(task) === "full") {
    const probes = currentProbes ?? readToolExecutions(execution.directory, task.id, "reviewer", identity)
    const needsShellProbe =
      mode === "executable_check" || mode === "reproducible_process" || mode === "behavioral_trace"
    const needsWebProbe = mode === "factual_verification"
    if ((execution.context_protocol === "capsule_v1" || probes.length > 0) && (needsShellProbe || needsWebProbe)) {
      const tools = needsWebProbe ? WEB_TOOLS : SHELL_TOOLS
      if (!hasSuccessfulExecution(probes, tools)) {
        return {
          ok: false,
          reason: needsWebProbe
            ? "审查未做独立查证（无成功的 webfetch/websearch 记录）"
            : "审查未做独立验证（无成功的命令执行记录）",
          reReviewPrompt: [
            `## 重审（缺独立验证）：${task.title}`,
            needsWebProbe
              ? "上一次审查判了 PASS，但会话里没有任何成功的资料查询记录——只凭阅读下结论不足以放行。"
              : "上一次审查判了 PASS，但会话里没有任何成功的命令执行记录——只读代码不足以放行。",
            needsWebProbe
              ? "请**自己去核对权威来源**（webfetch/websearch），再给结论。"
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

const INSPECTION_POLICY_VERSION = "capsule-review-v1"

/** Validate while the reviewer still owns its session so missing evidence can be supplied in place. */
export function checkReviewSubmission(execution: CoordinatorExecution, taskID: string, jobID: string, report: string, verdict: "PASS" | "FAIL", probes: ToolExecution[]) {
  const graph = readTaskGraph(execution)
  const task = graph?.tasks.find((task) => task.id === taskID)
  const job = coordinatorSessionJob(execution.project_directory, jobID)
  if (!graph || !task || !job || job.execution_id !== execution.id || job.task_id !== taskID || job.role !== "reviewer") {
    return { ok: false as const, reason: "审查任务身份无效" }
  }
  const runtime = readTaskRuntime(execution, graph).tasks[taskID]!
  return checkReviewReport({ ...task, runtime }, report, execution.project_directory, execution, verdict,
    jobEvidenceIdentity(execution, job.dispatch_key, jobID, taskSpecHash(task)), probes)
}

function inspectionIdentity(task: ScheduledTask, execution: CoordinatorExecution) {
  if (execution.context_protocol !== "capsule_v1") return null
  const revision = taskArtifactRevision(task.runtime)
  if (!revision) return null
  const attempt = readCoordinatorAttempt(execution, task.id, revision)
  if (attempt?.status !== "committed" || !attempt.manifest_sha256) return null
  const specHash = taskSpecHash(task)
  const evidenceIdentity = workerEvidenceIdentity(task, execution)
  if (!evidenceIdentity) return null
  const verificationHash = createHash("sha256")
    .update(JSON.stringify(readToolExecutions(execution.directory, task.id, "worker", evidenceIdentity)))
    .digest("hex")
  const policyVersion = `${INSPECTION_POLICY_VERSION}:${effectiveReviewMode(task)}`
  return {
    cache_key: createHash("sha256")
      .update([execution.id, task.id, specHash, attempt.manifest_sha256, verificationHash, policyVersion].join("\0"))
      .digest("hex"),
    task_id: task.id,
    spec_hash: specHash,
    artifact_hash: attempt.manifest_sha256,
    verification_hash: verificationHash,
    policy_version: policyVersion,
  }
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
  const files = [...expandOutputs(worktree, task.outputs ?? []), ...artifactOutputPaths(worktree, executionDir, task.id, task.artifact_outputs ?? [])]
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
          writeTaskGraph(execution, imported, "user")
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
            detail =
              Array.isArray(j.tasks) && j.tasks.length > 0
                ? "规范路径存在任务图草稿，但尚无正式发布的任务图。先通过 coordinator_graph 指定 source 和 expected_revision 发布；读取草稿不会自动导入或启动任务。"
                : `文件已读取，但 tasks 为空或缺失（tasks=${Array.isArray(j.tasks) ? j.tasks.length + " 项" : "无 tasks 数组"}）。检查 task-graph.json 顶层是否有 "tasks" 数组。`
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
      const graphErrors = validateTaskGraph(graph, worktree)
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
      const escalations: Array<{ task_id: string; title: string; detail: string; code?: TaskBlockCode }> = []
      const advisories: Array<{ task_id: string; title: string; detail: string }> = []
      const invalidSpecRepairs: Array<{ task_id: string; title: string; reason: string; spec_hash: string }> = []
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
          if (
            task.runtime.state.kind === "blocked" &&
            (task.runtime.state.code === undefined || task.runtime.state.code === "needs_input")
          ) {
            setTaskWaiting(task.runtime)
            task.runtime.retry_count = 0
            task.runtime.review_failure_count = 0
            task.runtime.review_invalid_count = 0
            task.runtime.dispatch_recovery_count = 0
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
      const transientIngestNotes = new Set<string>()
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
        const findings = (graph.phases ?? []).flatMap((phase) => {
          const review = runtime.phases[String(phase.id)]
          if (phase.id >= (task.phase ?? 1) || !phase.milestone_review || review?.state.kind !== "satisfied" ||
            review.review_verdict === "PASS" || taskContextInputs(task) !== undefined) return []
          return [`- ${phase.name}: ${review.review_verdict ?? "UNKNOWN"}；${review.review_report
            ? `报告 ${review.review_report.path}；SHA-256 ${review.review_report.sha256}` : "没有完整报告快照，不能推定已解决。"}`]
        })
        if (role === "reviewer" && findings.length === 0) {
          const identity = inspectionIdentity(task, execution)
          const cached = identity ? readCoordinatorInspectionCache(execution, identity) : null
          // The stored manifest hash is not proof that the live workspace still
          // contains the accepted bytes. Recovery must recheck before reusing PASS.
          if (cached && verifyArtifactManifest(task, execution, worktree).ok) {
            setTaskCachedReviewPassed(task.runtime)
            events.push({
              type: "inspection_cache_hit",
              task_id: task.id,
              cache_key: cached.cache_key,
              policy_version: cached.policy_version,
            })
            ingestNotes.push(`${task.id}: 命中精确审查缓存，跳过 reviewer`)
            return
          }
        }
        const key = issueTaskDispatch(execution.id, task.id, task.runtime, role)
        let resolved = typeof prompt === "string" ? prompt : prompt()
        if (findings.length) resolved += [
          "", "### 已知跨任务审查问题",
          ...findings,
          "按本任务既有验收范围读取相关完整报告。交付/汇总报告必须区分已修复（附验证证据）、用户已接受（附答复依据）与未处理；不得把上游任务 completed 或正文 PASS 当作问题已关闭。",
          "这些是非阻塞顾问意见，不增加任务或人工确认；超出本任务范围的问题如实披露，不得声称已解决。",
        ].join("\n")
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
          task.runtime.artifact_baseline ??= captureOutputBaseline(artifactOutputDirectory(executionDir, task.id), task.artifact_outputs ?? [])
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
          workdir: effectiveTaskWorkdir(task),
          spec_hash: taskSpecHash(task),
        })
        return key
      }

      const notifyRecovery = (
        task: ScheduledTask,
        role: "worker" | "reviewer",
        via: "transient_error" | "owner_epoch" | "external_cancel" | "reissue",
        dispatchKey: string | undefined,
      ) => {
        if (!dispatchKey) return
        const reason = {
          transient_error: {
            summary: "a transient provider error",
            detail: "限流、过载或瞬时网络故障",
          },
          owner_epoch: {
            summary: "an agent owner lease expired",
            detail: "job owner lease 失效，原 job 已成为 orphan/superseded",
          },
          external_cancel: {
            summary: "its agent was cancelled",
            detail: "后台 job 被外部取消",
          },
          reissue: {
            summary: "dispatch registration was lost",
            detail: "派发凭据未注册对应后台 job",
          },
        }[via]
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:recovery:${via}:${dispatchKey}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "warning",
          summary: `Workflow "${execution.label ?? "Static Workflow"}" recovered task "${task.title}" after ${reason.summary}`,
          text: [
            `<coordinator-event execution="${execution.id}" status="warning">`,
            `任务 ${task.id}「${task.title}」的 ${role === "worker" ? "worker" : "reviewer"} 遭遇${reason.detail}。`,
            `系统已自动签发新凭据 ${dispatchKey} 并继续运行；未消耗任务返工预算，无需人工批准。`,
            "请简要报告本次恢复事件；无需主动查询、重试或另行派发任务。",
            "</coordinator-event>",
          ].join("\n"),
        })
      }

      const blockTask = (task: ScheduledTask, code: Exclude<TaskBlockCode, "invalid_spec">, detail: string) => {
        // 上报必须给人完整故事和出路：历次死因 + 可执行的人工选项，
        // 而不是只有最后一次错误摘要（否则用户面对 blocked 无从下手，弱 Main 只会盲目重试）。
        const history = task.runtime.failure_history ?? []
        const parts = [detail.slice(0, 800)]
        if (history.length > 0) {
          parts.push("", "历次失败：")
          history.forEach((f) => parts.push(`- [${f.kind}] ${f.detail.slice(0, 160)}`))
        }
        const recovery =
          code === "needs_input"
            ? [
                '请回答上面的具体问题；Main 收到答复后调用 coordinator_control({action:"clarify_task", task_id, clarification}) 解冻。',
              ]
            : code === "dependency_cancelled"
              ? ["需由 Architect 修改本任务依赖或发布替代任务；修改后的任务规格发布时会自动恢复。"]
              : [
                  '可调用 coordinator_control({action:"retry_task", task_id, clarification?}) 开启新的重试预算；补充说明会注入下一轮。',
                  "若根因是任务路径、验收标准或依赖错误，应由 Architect 修订本任务规格；发布后会自动恢复。",
                ]
        parts.push("", "正确恢复方式：", ...recovery, "也可 cancel_task 明确放弃；不要把本故障伪装成用户澄清。")
        const full = parts.join("\n")
        setTaskBlocked(task.runtime, full.slice(0, 2500), code)
        escalations.push({ task_id: task.id, title: task.title, detail: full, code })
      }

      const ingestWorker = (task: ScheduledTask, text: string, jobFailed: boolean, identity: ToolExecutionIdentity) => {
        transitions++
        // 恢复连击数在消化到真实结果时清零，但 transient 分支必须用**清零前**的值判上限——
        // 曾在清零之后才读它（恒为 0），「3 次换凭据重派」的上限从未生效：
        // 持续限流/网络故障 = 无限重派完整 worker 会话，永不 block（整个状态机唯一的无界花费路径）。
        const recoveryStreak = task.runtime.dispatch_recovery_count
        task.runtime.dispatch_recovery_count = 0
        const retryCount = task.runtime.retry_count
        const budget = task.constraints?.retry_budget ?? 3
        if (!jobFailed && parseBlockedSignal(text)) {
          blockTask(task, "needs_input", text.slice(0, 1500) || "Worker 报告 blocked 但未附说明。")
          return
        }
        if (jobFailed) {
          const errorClass = classifyJobError(text)
          if (errorClass === "fatal") {
            // 只有人能解决（没钱/凭据失效/模型下线）：不返工、不扣预算，
            // 阻塞本任务并暂停整个执行——这是执行级故障，接下来每个任务都会撞同一堵墙。
            recordTaskFailure(task, "致命错误", text || "（无错误输出）")
            blockTask(task, "infrastructure", fatalErrorAdvice(text))
            events.push({ type: "fatal_error", task_id: task.id, detail: text.slice(0, 300) })
            fatalStop = true
            return
          }
          if (errorClass === "transient") {
            // 系统自愈类（限流/过载/瞬时网络）：不是 worker 的质量问题，不扣重试预算。
            // 会话内退避已经重试过才走到这一步；换新凭据重派，AIMD 容量层同时在降并发。
            // 与 owner takeover 共用 dispatch_recovery_count 上限，防持续故障无限重派。
            // 注意用清零前抓的 recoveryStreak（见函数顶部）——读清零后的值上限永不触发。
            if (recoveryStreak >= 3) {
              blockTask(
                task,
                "infrastructure",
                `持续限流/网络故障（会话内退避 + 3 次换凭据重派均未成功），需人工介入。最后错误：${text.slice(0, 500)}\n可等待一段时间后 coordinator_control({action:"retry_task"}) 重试，或 /models 换模型。`,
              )
              return
            }
            task.runtime.dispatch_recovery_count = recoveryStreak + 1
            const recoveryKey = dispatchAction(
              task,
              "worker",
              "dispatch_worker",
              () =>
                [
                  "## 瞬时故障恢复",
                  "上一个生产 job 因限流/网络等瞬时故障中断（非任务失败），请重新完整执行本任务。",
                  "",
                  buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                ].join("\n"),
              `瞬时故障恢复: ${task.title}`,
            )
            events.push({ type: "recover", task_id: task.id, via: "transient_error", role: "worker" })
            notifyRecovery(task, "worker", "transient_error", recoveryKey)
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
                  buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                ].join("\n\n"),
              `返工: ${task.title}`,
            )
          } else {
            blockTask(
              task,
              "production_failed",
              `生产多次失败，自动重试次数 ${retryCount}/${budget} 已用尽，需人工介入。最后输出摘要：${text.slice(0, 800)}`,
            )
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
                  buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                ].join("\n\n"),
              `退回重做（降级措辞: ${fallbackHits.slice(0, 3).join(", ")}）`,
            )
          } else {
            blockTask(
              task,
              "production_failed",
              `多次返工后仍含降级措辞（${fallbackHits.join(", ")}），自动重试次数 ${retryCount}/${budget} 已用尽，需人工决定。`,
            )
          }
          return
        }
        // Gate A：产出契约闸门——声明的 outputs 必须真的出现在项目里。
        // 这是 outputs 契约的机制兑现：不再是"worker 说完成就算完成"，也堵死"绕开约定另找地方写"。
        const projectDeclared = verifyDeclaredOutputs(worktree, task.outputs ?? [])
        const artifactDeclared = verifyDeclaredOutputs(artifactOutputDirectory(executionDir, task.id), task.artifact_outputs ?? [])
        const declared = !projectDeclared.ok ? projectDeclared : artifactDeclared
        if (!declared.ok) {
          recordTaskFailure(task, "产出未落盘", `缺少：${declared.missing.join("、")}`)
          if (retryCount >= budget) {
            blockTask(
              task,
              "missing_output",
              `声明的产出始终未落盘（缺少：${declared.missing.join("、")}），自动重试次数 ${retryCount}/${budget} 已用尽，需人工介入。`,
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
                `项目 outputs 相对 ${worktree}；内部 artifact_outputs 相对 ${artifactOutputDirectory(executionDir, task.id)}。请写到各自声明位置再提交。`,
                "",
                failureGuidance(task),
                "",
                buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
              ].join("\n"),
            `补产出: ${task.title}（缺 ${declared.missing.length} 个，第 ${retryCount + 1}/${budget} 次）`,
          )
          return
        }
        // Gate A2：产物相对派发前基线必须真的变了。只查"文件存在"分不清
        // "本轮真的产出了东西"和"这文件本来就在、worker 一个字没动"。
        if (((task.outputs?.length ?? 0) + (task.artifact_outputs?.length ?? 0)) > 0 && task.constraints?.adopt_existing_outputs !== true) {
          const projectDrift = task.outputs?.length ? outputsChangedSinceBaseline(worktree, task.outputs, task.runtime.output_baseline) : { changed: false as const, unchanged: [] }
          const artifactDrift = task.artifact_outputs?.length ? outputsChangedSinceBaseline(artifactOutputDirectory(executionDir, task.id), task.artifact_outputs, task.runtime.artifact_baseline) : { changed: false as const, unchanged: [] }
          const drift = projectDrift.changed || artifactDrift.changed ? { changed: true as const } : { changed: false as const, unchanged: [...projectDrift.unchanged, ...artifactDrift.unchanged] }
          if (!drift.changed) {
            recordTaskFailure(task, "产物未变更", `声明的产物与派发前完全一致：${drift.unchanged.join("、")}`)
            if (retryCount >= budget) {
              blockTask(
                task,
                "unchanged_output",
                `声明的产物始终与派发前一致（${drift.unchanged.join("、")}），未见本轮产出，自动重试次数 ${retryCount}/${budget} 已用尽，需人工介入。` +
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
                  buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                ].join("\n"),
              `产物未变更: ${task.title}（第 ${retryCount + 1}/${budget} 次）`,
            )
            return
          }
        }
        // Gate A3：outputs 是验收契约，不是完整写入白名单。附带文件可以写入任务 workdir；
        // workdir 外的错位产物持续记账到删除，避免返工时不再触碰就把遗留副本漏过去。
        const workerRecords = readToolExecutions(executionDir, task.id, "worker", identity)
        const writes = unexpectedProjectWrites(workerRecords, {
          projectDirectory: worktree,
          workdir: effectiveTaskWorkdir(task),
          priorWrites: task.runtime.unexpected_write_paths,
        })
        if (!writes.ok) {
          task.runtime.unexpected_write_paths = writes.unexpected
          recordTaskFailure(task, "工作目录外写入", `workdir 之外仍存在：${writes.unexpected.join("、")}`)
          if (retryCount >= budget) {
            blockTask(
              task,
              "production_failed",
              `Worker 在任务 workdir 之外留下项目文件（${writes.unexpected.join("、")}），自动重试次数 ${retryCount}/${budget} 已用尽，需人工介入。`,
            )
            return
          }
          task.runtime.retry_count = retryCount + 1
          dispatchAction(
            task,
            "worker",
            "dispatch_rework",
            () =>
              [
                `## 清理错位产物：${task.title}`,
                `以下路径位于任务 workdir 之外，必须删除或移动到正确工作目录：${writes.unexpected.join("、")}`,
                "outputs 是必须验收的主产物；workdir 内允许任务所需的辅助文件，不要在 workdir 外留下重复产物。",
                failureGuidance(task),
                buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
              ].join("\n\n"),
            `清理错位产物: ${task.title}（第 ${retryCount + 1}/${budget} 次）`,
          )
          return
        }
        task.runtime.unexpected_write_paths = undefined
        // Gate B0/B: 产物落盘 + 证据门禁（磁盘是唯一事实源）。
        // 证据返工同样吃重试预算：门禁摩擦不允许无限循环（真实事故：措辞踩不中信号词，attempt 无限重派）
        const evidence = checkWorkerEvidence(task, text, worktree, executionDir, identity)
        if (!evidence.ok) {
          recordTaskFailure(task, "证据门禁", evidence.reason ?? "证据不达标")
          if (retryCount >= budget) {
            blockTask(
              task,
              "missing_evidence",
              `证据门禁多次未通过（${evidence.reason ?? "原因未记录"}），自动重试次数 ${retryCount}/${budget} 已用尽。产物可能已存在，但缺少覆盖产物的真实验证记录。需补齐证据后重试；这不表示 Token 或账户余额用完。证据目录：${taskArtifactDir(executionDir, task)}。`,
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
                buildWorkerPrompt(task, worktree, executionDir, taskMap, execution, "verification"),
              ].join("\n\n"),
            `补充证据: ${task.title}（${evidence.reason ?? ""}，第 ${retryCount + 1}/${budget} 次）`,
          )
          return
        }
        // A successful production pass does not prove that the reviewer's defects
        // were fixed. Keep their complete reports for the independent re-review.
        task.runtime.failure_history = task.runtime.failure_history?.filter(
          (failure) => !failure.report || failure.report.spec_hash === taskSpecHash(task),
        )
        // 交接摘要落盘：下游任务派发时注入，修「任务之间没有关联」——见 writeTaskHandoff 注释
        writeTaskHandoff(executionDir, task, text)
        outbox.push(
          prepareArtifactCommit(
            task,
            task.runtime.state.kind === "worker_running" ? task.runtime.state.job_id : "",
            executionDir,
            worktree,
          ),
        )
        // 分级审查决策（review_mode 第三轴，effectiveReviewMode 强制）。
        // 历史教训：曾按 verification_mode 给 executable_check **推断式**免审——依据只是
        // "正则在 worker 自述里匹到了运行痕迹词"，用最弱的证据豁免最重要的核验，已废除。
        // gates_only 与其有本质区别：① 免审由 architect 逐任务显式声明（永不默认、永不推断）；
        // ② 信任根是运行时工具调用记录（代理伪造不了没发起过的调用），记录缺失自动按 light 派审；
        // ③ 任务出过任何质量失败即永久升格 full（recordTaskFailure 置位，不可逆）。
        const reviewTier = effectiveReviewMode(task)
        if (reviewTier === "gates_only") {
          const records = workerRecords
          const declaredVerifiers = task.constraints?.verifiers ?? []
          const coverage = verificationCoversOutputs(records, {
            worktree,
            outputs: task.outputs ?? [],
            verifiers: declaredVerifiers,
          })
          const gatesEligible =
            execution.context_protocol === "legacy"
              ? records.length > 0
              : declaredVerifiers.length > 0 && coverage.ok && coverage.via === "declared_verifier"
          if (gatesEligible) {
            setTaskGatesOnlyCompleted(task.runtime)
            const artifactRevision = taskArtifactRevision(task.runtime)
            if (artifactRevision) {
              outbox.push({
                kind: "cleanup_scratch",
                task_id: task.id,
                artifact_revision: artifactRevision,
                path: path.join(taskArtifactDir(executionDir, task), "scratch"),
              })
            }
            events.push({ type: "review_tier", task_id: task.id, tier: "gates_only", outcome: "completed" })
            ingestNotes.push(`${task.id}: gates_only 档——机械门禁全过（含运行时执行记录），免审直接完成`)
            return
          }
          events.push({
            type: "review_tier",
            task_id: task.id,
            tier: "gates_only",
            outcome: "upgraded_light",
            reason:
              records.length === 0
                ? "no_tool_records"
                : declaredVerifiers.length === 0
                  ? "no_declared_verifier"
                  : coverage.via !== "declared_verifier"
                    ? "declared_verifier_not_run"
                    : (coverage.reason ?? "verification_does_not_cover_outputs"),
          })
          ingestNotes.push(
            `${task.id}: gates_only 资格不足（${records.length === 0 ? "无运行时工具记录" : declaredVerifiers.length === 0 ? "未声明 constraints.verifiers" : coverage.via !== "declared_verifier" ? "未运行已声明 verifier" : (coverage.reason ?? "验证未覆盖产物")}），本次按 light 派审`,
          )
        }
        dispatchAction(
          task,
          "reviewer",
          "dispatch_reviewer",
          buildReviewPrompt(
            task,
            worktree,
            executionDir,
            text || "（无摘要，直接读项目内产物核查）",
            taskMap,
            execution,
          ),
          `审查: ${task.title}`,
        )
      }

      const ingestReviewerFailure = (task: ScheduledTask, errorText: string) => {
        transitions++
        const errorClass = classifyJobError(errorText)
        if (errorClass === "fatal") {
          // 执行级致命错误（没钱/凭据/模型）：审查再重试 2 次也一样死，直接阻塞并暂停执行
          blockTask(task, "infrastructure", fatalErrorAdvice(errorText))
          events.push({ type: "fatal_error", task_id: task.id, detail: errorText.slice(0, 300) })
          fatalStop = true
          return
        }
        if (errorClass === "transient") {
          const recoveryCount = task.runtime.dispatch_recovery_count
          if (recoveryCount >= 3) {
            blockTask(
              task,
              "infrastructure",
              `审查持续遭遇限流/网络故障（3 次换凭据恢复均失败），需等待服务恢复或切换模型。最后错误：${errorText.slice(0, 500)}`,
            )
            return
          }
          task.runtime.dispatch_recovery_count = recoveryCount + 1
          const recoveryKey = dispatchAction(
            task,
            "reviewer",
            "dispatch_reviewer",
            buildReviewPrompt(
              task,
              worktree,
              executionDir,
              "（审查因瞬时基础设施故障中断，重新核查同一产物）",
              taskMap,
              execution,
            ),
            `审查瞬时故障恢复: ${task.title}`,
          )
          events.push({ type: "recover", task_id: task.id, via: "transient_error", role: "reviewer" })
          notifyRecovery(task, "reviewer", "transient_error", recoveryKey)
          return
        }
        task.runtime.dispatch_recovery_count = 0
        const failureCount = task.runtime.review_failure_count
        if (failureCount < 2) {
          task.runtime.review_failure_count = failureCount + 1
          dispatchAction(
            task,
            "reviewer",
            "dispatch_reviewer",
            buildReviewPrompt(task, worktree, executionDir, "（审查中断重试：直接读产物目录核查）", taskMap, execution),
            `重审: ${task.title}`,
          )
        } else {
          blockTask(task, "review_failed", "审查多次失败，需人工介入。")
        }
      }

      const ingestReviewer = (task: ScheduledTask, text: string, dispatchKey: string, jobID: string) => {
        transitions++
        task.runtime.dispatch_recovery_count = 0
        task.runtime.review_failure_count = 0
        if (parseBlockedSignal(text)) {
          blockTask(task, "needs_input", text.slice(0, 1500) || "Reviewer 报告 blocked 但未附说明。")
          return
        }
        // The matching durable job output is dispatch-bound; coordinator persists the report separately.
        const reportText = text
        const decision =
          execution.review_protocol === "structured" ? readCoordinatorReviewDecision(execution, jobID) : null
        const decisionMatches =
          decision !== null &&
          decision.task_id === task.id &&
          decision.dispatch_key === dispatchKey &&
          decision.artifact_revision === taskArtifactRevision(task.runtime) &&
          decision.produced_graph_revision === task.runtime.artifact_graph_revision &&
          decision.produced_spec_hash === task.runtime.artifact_spec_hash
        const invalidSpec = decisionMatches && decision?.verdict === "invalid_spec"
        const insufficientContext = decisionMatches && decision?.verdict === "insufficient_context"
        const verdict =
          execution.review_protocol === "structured"
            ? decisionMatches &&
              decision &&
              decision.verdict !== "invalid_spec" &&
              decision.verdict !== "insufficient_context"
              ? (decision.verdict.toUpperCase() as "PASS" | "FAIL")
              : null
            : parseReviewVerdict(reportText)
        // Gate C: 审查报告合格性门禁（无明确结论 / 缺领域必含项 = 无效审查，重审上限 2 次）
        const review = verdict
          ? checkReviewReport(
              task,
              reportText,
              worktree,
              execution,
              verdict,
              jobEvidenceIdentity(execution, dispatchKey, jobID, taskSpecHash(task)),
            )
          : { ok: true }
        if (review.requiresRecommit) {
          // A reviewer cannot repair a broken producer commitment by reviewing it
          // again. Return to the producer under the existing bounded retry budget.
          const reason = review.reason ?? "已提交的交付物或提交清单发生变化"
          recordTaskFailure(task, "交付物完整性校验失败", reason)
          if (task.runtime.retry_count >= (task.constraints?.retry_budget ?? 3)) {
            blockTask(task, "review_failed", `交付物完整性校验失败，自动重试次数 ${task.runtime.retry_count}/${task.constraints?.retry_budget ?? 3} 已用尽：${reason}`)
            return
          }
          task.runtime.retry_count++
          dispatchAction(
            task,
            "worker",
            "dispatch_rework",
            () =>
              [
                buildReworkPrompt(
                  task,
                  `审查结论未被接受：${reason}。先核对变更、修复并重新提交交付物，不能仅重复审查旧清单。\n验证用的数据库、缓存和临时数据必须与已提交交付物隔离；不要删除用户数据或修改提交清单来绕过校验。`,
                ),
                buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
              ].join("\n\n"),
            `返工（交付物需重新提交）: ${task.title}`,
          )
          events.push({ type: "review_artifact_changed", task_id: task.id, reason })
          return
        }
        if ((!invalidSpec && !insufficientContext && verdict === null) || !review.ok) {
          const invalidCount = task.runtime.review_invalid_count
          const protocolReason =
            execution.review_protocol === "structured"
              ? decision
                ? "结构化结论与当前 reviewer dispatch 或产物身份不匹配"
                : "reviewer 未调用 coordinator_review_verdict 提交结构化结论"
              : "未识别到明确 PASS/FAIL 结论"
          if (invalidCount < 2) {
            task.runtime.review_invalid_count = invalidCount + 1
            dispatchAction(
              task,
              "reviewer",
              "dispatch_reviewer",
              [
                review.reReviewPrompt ??
                  `## 重审（报告无效）：${task.title}\n上一次审查无有效控制结论：${protocolReason}。`,
                buildReviewPrompt(task, worktree, executionDir, "（重审：直接读产物目录核查）", taskMap, execution),
              ].join("\n\n"),
              `重审（${review.reason ?? protocolReason}）`,
            )
          } else {
            blockTask(
              task,
              "review_failed",
              `连续多次审查报告无效，需人工介入。最后一次：${verdict === null ? protocolReason : (review.reason ?? "审查报告未通过合格性门禁")}`,
            )
          }
          return
        }
        task.runtime.review_invalid_count = 0
        outbox.push(prepareReviewReport(task, reportText, dispatchKey, jobID, executionDir))
        events.push({
          type: "review_audit",
          task_id: task.id,
          verdict: invalidSpec ? "INVALID_SPEC" : insufficientContext ? "INSUFFICIENT_CONTEXT" : verdict,
          produced_graph_revision: task.runtime.artifact_graph_revision,
          produced_spec_hash: task.runtime.artifact_spec_hash,
          reviewed_graph_revision: execution.graph_revision,
          reviewed_spec_hash: taskSpecHash(task),
        })
        if (insufficientContext && decision) {
          const reason = decision.reasons.join("；")
          if (effectiveReviewMode(task) !== "full") {
            task.runtime.review_context_escalated = true
            dispatchAction(
              task,
              "reviewer",
              "dispatch_reviewer",
              buildReviewPrompt(
                task,
                worktree,
                executionDir,
                `轻审查证据不足：${reason || "需要读取或运行产物后才能判断"}`,
                taskMap,
                execution,
              ),
              `升级 full 审查: ${task.title}`,
            )
            events.push({ type: "review_context_escalated", task_id: task.id, reasons: decision.reasons })
            ingestNotes.push(`${task.id}: light reviewer 证据不足，已无损升级 full（未消耗返工或审查预算）`)
            return
          }
          blockTask(
            task,
            "review_failed",
            `full 审查仍报告上下文不足，已停止自动循环，需人工核查。原因：${reason || "未提供原因"}`,
          )
          events.push({ type: "review_context_blocked", task_id: task.id, reasons: decision.reasons })
          return
        }
        if (invalidSpec && decision) {
          const reason = decision.reasons.join("；")
          setTaskInvalidSpecBlocked(
            task.runtime,
            `审查发现任务规格越界或不可满足：${reason}\n请让 Architect 修订任务 ${task.id} 的验收范围；规格实际变化后会自动复审或重产。`,
            taskSpecHash(task),
          )
          invalidSpecRepairs.push({
            task_id: task.id,
            title: task.title,
            reason,
            spec_hash: taskSpecHash(task),
          })
          events.push({ type: "invalid_spec", task_id: task.id, reasons: decision.reasons })
          ingestNotes.push(`${task.id}: reviewer 提交 invalid_spec，等待 Architect 修订本任务规格`)
          return
        }
        if (verdict === "FAIL") {
          // 审查未通过 → 派 worker 携审查报告返工（预算内）
          recordTaskFailure(
            task,
            "审查 FAIL",
            reportText,
            persistReviewFeedback({
              execution,
              task_id: task.id,
              spec_hash: taskSpecHash(task),
              dispatch_key: dispatchKey,
              job_id: jobID,
              report: reportText,
            }),
          )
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
                  buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                ].join("\n\n"),
              `返工（审查 FAIL）: ${task.title}`,
            )
          } else {
            blockTask(
              task,
              "review_failed",
              `审查多次 FAIL，自动重试次数 ${retryCount}/${budget} 已用尽。最后审查报告摘录：${reportText.slice(0, 800)}`,
            )
          }
          return
        }
        const identity = inspectionIdentity(task, execution)
        if (identity && decision) {
          writeCoordinatorInspectionCache(execution, {
            ...identity,
            reasons: decision.reasons,
            report: reportText,
          })
          events.push({ type: "inspection_cache_store", task_id: task.id, cache_key: identity.cache_key })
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
              blockTask(
                task,
                "infrastructure",
                `${role === "worker" ? "生产" : "审查"}连续 3 次失去 job owner，需人工介入。`,
              )
              continue
            }
            task.runtime.dispatch_recovery_count = recoveryCount + 1
            if (role === "worker") {
              const recoveryKey = dispatchAction(
                task,
                "worker",
                "dispatch_worker",
                () =>
                  [
                    "## Owner takeover 恢复",
                    "上一个 job owner lease 已失效；旧 owner 的迟到提交会被 epoch fence 拒绝。",
                    "",
                    buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                  ].join("\n"),
                `Owner 恢复: ${task.title}`,
              )
              notifyRecovery(task, "worker", "owner_epoch", recoveryKey)
            } else {
              const recoveryKey = dispatchAction(
                task,
                "reviewer",
                "dispatch_reviewer",
                buildReviewPrompt(
                  task,
                  worktree,
                  executionDir,
                  "（Reviewer owner 失效后重新核查）",
                  taskMap,
                  execution,
                ),
                `Owner 恢复重审: ${task.title}`,
              )
              notifyRecovery(task, "reviewer", "owner_epoch", recoveryKey)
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
              blockTask(
                task,
                "infrastructure",
                `${role === "worker" ? "生产" : "审查"} job 连续 3 次被外部取消，需人工介入。`,
              )
              continue
            }
            task.runtime.dispatch_recovery_count = recoveryCount + 1
            if (role === "worker") {
              const recoveryKey = dispatchAction(
                task,
                "worker",
                "dispatch_worker",
                () =>
                  [
                    "## 外部取消恢复",
                    "上一个生产 job 被外部取消（非任务失败），请重新完整执行本任务。",
                    "",
                    buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
                  ].join("\n"),
                `外部取消恢复: ${task.title}`,
              )
              notifyRecovery(task, "worker", "external_cancel", recoveryKey)
            } else {
              const recoveryKey = dispatchAction(
                task,
                "reviewer",
                "dispatch_reviewer",
                buildReviewPrompt(
                  task,
                  worktree,
                  executionDir,
                  "（审查 job 被外部取消后重新核查）",
                  taskMap,
                  execution,
                ),
                `外部取消恢复重审: ${task.title}`,
              )
              notifyRecovery(task, "reviewer", "external_cancel", recoveryKey)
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
          if (role === "worker") {
            ingestWorker(
              task,
              text,
              failed,
              jobEvidenceIdentity(execution, d.key, finished.id, task.runtime.artifact_spec_hash),
            )
          } else if (failed) ingestReviewerFailure(task, text)
          else ingestReviewer(task, text, d.key, finished.id)
          const accepted = role === "worker" ? task.runtime.artifact_job_id === finished.id : task.runtime.state.kind === "completed"
          task.runtime.job_results ??= {}
          task.runtime.job_results[finished.id] = { accepted,
            ...(!accepted ? { reason: (taskBlockedReason(task.runtime) ?? actions.findLast((action) => action.task_id === task.id)?.description ?? "未通过验收门禁").slice(0, 1000) } : {}),
          }
          continue
        }
        if (match.some((j) => j.status === "running")) continue // 在跑，等 listen 叫醒
        if (d.state === "issued" && durableActionKeys.has(d.key)) {
          const note = `${task.id}: 重投尚未领取的 durable dispatch ${d.key}`
          ingestNotes.push(note)
          transientIngestNotes.add(note)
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
          blockTask(
            task,
            "infrastructure",
            `${role === "worker" ? "生产" : "审查"}派发连续 3 次未注册后台任务，需人工介入。`,
          )
          continue
        }
        task.runtime.dispatch_recovery_count = recoveryCount + 1
        if (role === "worker") {
          const recoveryKey = dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () =>
              [
                "## 派发中断恢复",
                "上一次派发没有对应的已注册后台任务。旧凭据已经失效，请在项目声明路径上重新完整写入产物。",
                "",
                buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
              ].join("\n"),
            `中断恢复: ${task.title}`,
          )
          notifyRecovery(task, "worker", "reissue", recoveryKey)
          ingestNotes.push(`${task.id}: worker 凭据 ${d?.key ?? "无"} 未注册，已签发新凭据`)
          events.push({ type: "recover", task_id: task.id, via: "reissue", role: "worker" })
        } else {
          const recoveryKey = dispatchAction(
            task,
            "reviewer",
            "dispatch_reviewer",
            buildReviewPrompt(
              task,
              worktree,
              executionDir,
              "（审查派发中断重试：直接读取产物核查）",
              taskMap,
              execution,
            ),
            `重审（派发恢复）: ${task.title}`,
          )
          notifyRecovery(task, "reviewer", "reissue", recoveryKey)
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
              // 里程碑审查是**顾问**，不阻塞阶段推进——跨任务正确性由下游任务自己的可执行门禁
              // （接口坏了它 import/测试当场红）+ 集成验证任务（真把系统跑起来）兜底。
              // 无论结论如何，审查跑完即 satisfied（它的工作完成了，不再重派）；
              // FAIL 只把发现的问题**显眼上报**给用户，由用户决定是否停下处理，绝不自动卡住流水线。
              const report = phaseFinished.output ?? ""
              const reportNotice = milestoneReport(execution, phase.id, report, 8_000, phaseRuntime, phaseFinished.started_at)
              const verdictText = reportNotice.text
              const parsedVerdict = parseReviewVerdict(verdictText)
              // Conflicting declared conclusions cannot justify an acceptance
              // notification. Narrative references to old failures are not verdicts.
              const milestoneVerdict =
                parsedVerdict === "PASS" &&
                verdictText
                  .split(/\r?\n/)
                  .some(
                    (line) =>
                      /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:审查结论|review\s+verdict|verdict)(?:\*\*|__)?\s*[:：]/i.test(
                        line,
                      ) && parseReviewVerdict(line) === "FAIL",
                  )
                  ? null
                  : parsedVerdict
              setPhaseSatisfied(phaseRuntime, milestoneVerdict ?? "UNKNOWN")
              if (milestoneVerdict === "FAIL") {
                advisories.push({
                  task_id: `phase-${phase.id}`,
                  title: `阶段 ${phase.id} 里程碑审查发现问题（顾问意见，不阻塞后续阶段）`,
                  detail: [
                    `阶段 ${phase.id} 的里程碑审查判定 FAIL。**后续阶段不会被自动挡住**——这是顾问意见，由你决定怎么处理。`,
                    ...reportNotice.lines,
                    "如需处理：(a) 让 architect 增量发布修复任务；(b) coordinator_control 重试相关任务；" +
                      '(c) 若要暂停后续，先 coordinator_control({action:"pause"}) 再改蓝图。',
                  ].join("\n"),
                })
                ingestNotes.push(`phase-${phase.id}: 里程碑审查 FAIL（顾问，不阻塞），已上报用户`)
              } else if (milestoneVerdict === "PASS") {
                ingestNotes.push(`phase-${phase.id}: 里程碑审查 PASS`)
              } else {
                ingestNotes.push(`phase-${phase.id}: 里程碑审查完成，但未给出明确 PASS/FAIL 结论（供参考）`)
              }
            } else clearPhaseDispatch(phaseRuntime)
            events.push({
              type: "result",
              task_id: `phase-${phase.id}`,
              worker_type: "architect",
              status: phaseFinished.status,
            })
          } else if (pd.state === "issued" && durableActionKeys.has(pd.key)) {
            const note = `phase-${phase.id}: 重投尚未领取的 durable dispatch ${pd.key}`
            ingestNotes.push(note)
            transientIngestNotes.add(note)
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
              buildReviewPrompt(task, worktree, executionDir, "（迁移恢复：直接读取产物核查）", taskMap, execution),
              `审查: ${task.title}`,
            ),
          )
      }

      // Phase 2: 找出就绪任务（DAG 入度=0，依赖全部 completed）；依赖被取消的任务阻塞并升级。
      // phase 是硬时序屏障：低阶段任务未全部终态前，高阶段任务不就绪——architect 漏写依赖边时的兜底
      // （真实事故：config 依赖 utils 的函数但没写边，被并行派发）。里程碑审查保持异步，不参与屏障。
      // 阶段屏障只等**低阶段任务**终态（依赖驱动，总会解析）——里程碑审查**不参与屏障**。
      // 曾让"里程碑必须 satisfied"参与屏障，结果把"进下一阶段"押在弱模型稳定产出精确结论上，
      // 一漏格式就死锁（真实事故：Phase 门闸卡死）。跨任务正确性由更靠谱的东西兜：下游任务
      // 自己的可执行门禁（接口坏了它 import/测试当场红）+ 集成验证任务（真把系统跑起来）。
      // 里程碑审查降为顾问：照跑、结论照解析上报，但不拦阶段推进（见摄入处）。
      const unapprovedPhases = (graph.phases ?? []).filter((phase) => phase.require_approval &&
        (runtime.phases[String(phase.id)]?.approval?.approved_at === undefined ||
          runtime.phases[String(phase.id)]?.approval?.fingerprint !== phaseApprovalFingerprint(graph, runtime, phase.id)))
      for (const phase of mode === "active" ? unapprovedPhases : []) {
        const phaseTasks = tasks.filter((task) => task.phase === phase.id)
        if (!phaseTasks.length || phaseTasks.some((task) => !["completed", "cancelled"].includes(task.runtime.state.kind))) continue
        const fingerprint = phaseApprovalFingerprint(graph, runtime, phase.id)
        const phaseRuntime = runtime.phases[String(phase.id)]!
        if (phaseRuntime.approval?.fingerprint !== fingerprint) {
          phaseRuntime.approval = { fingerprint, requested_at: Date.now() }
          phaseRuntime.revision++
        }
        outbox.push({
          kind: "notify_main", notification_id: `${execution.id}:phase:${phase.id}:approval:${fingerprint}`,
          message_id: MessageID.ascending(), session_id: execution.root_session_id, status: "blocked",
          text: `阶段 ${phase.name} 已完成，正在按用户要求等待人工检查。后续阶段已由调度器阻止派发。\n请展示本阶段成果并等待用户明确确认；不得把先前的蓝图确认当作本次阶段批准。\n用户确认后调用 coordinator_control({action:"approve_phase",phase_id:${phase.id},graph_revision:${execution.graph_revision}})。`,
        })
      }
      const phaseBarrierBlocked = (task: ScheduledTask) =>
        task.phase !== undefined &&
        (unapprovedPhases.some((phase) => phase.id < task.phase!) || tasks.some((other) => {
          if (other.phase === undefined || other.phase >= task.phase!) return false
          const status = taskPublicStatus(other.runtime)
          return status !== "completed" && status !== "cancelled"
        }))
      const readyTasks: ScheduledTask[] = []
      for (const task of tasks) {
        if (task.runtime.state.kind !== "waiting") continue
        if (phaseBarrierBlocked(task)) continue
        const depIds = getDependencyIds(task)
        const cancelledDeps = depIds.filter((id) => taskMap.get(id)?.runtime.state.kind === "cancelled")
        if (cancelledDeps.length > 0) {
          blockTask(
            task,
            "dependency_cancelled",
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
        // Accepted Worker output remains owned until its independent review ends.
        // Otherwise an unrelated Worker can invalidate the artifact being reviewed.
        .filter((task) => ["running", "pending_review"].includes(taskPublicStatus(task.runtime)))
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

      // CCB 的并发额度属于单个 workflow run；Static Workflow 对应单个 execution。
      const runningNow = jobs.filter((job) => job.status === "running").length
      const slots = Math.max(0, execution.max_concurrency - runningNow)
      const deferredCount = Math.max(0, readyTasks.length - Math.min(dispatchable.length, slots))
      if (mode === "active") {
        for (const task of dispatchable.slice(0, slots)) {
          dispatchAction(
            task,
            "worker",
            "dispatch_worker",
            () => buildWorkerPrompt(task, worktree, executionDir, taskMap, execution),
            task.title,
          )
        }
      }

      // Phase 3: 阶段里程碑审查（顾问，跑一次即 satisfied；全局最多 5 次 architect 派发）。
      // 不再有"预算耗尽却卡住"的升级——里程碑不阻塞任何阶段，跑不成也只是少一份顾问意见，
      // 后续阶段照常推进（跨任务正确性由下游可执行门禁 + 集成验证任务兜底）。
      if (graph.phases && mode === "active") {
        for (const phase of graph.phases) {
          const phaseRuntime = runtime.phases[String(phase.id)]
          if (!phase.milestone_review) continue
          if (phaseRuntime.state.kind === "satisfied") continue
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
                `审查报告只写入：${path.join(executionDir, "plan", `milestone-review-phase-${phase.id}.md`)}。禁止写入 log/ 或 artifacts/。`,
                "",
                "### 本阶段任务",
                ...phaseTasks.map((t) => `- ${t.id}: ${t.title}`),
                "",
                "### 结论（必须给出，缺失则该报告只作参考）",
                "在报告最后**单独一行**写「审查结论：PASS」或「审查结论：FAIL」（二选一，不得写成「PASS / FAIL」）。",
                "你的审查是**顾问意见**：结论不阻塞后续阶段（跨任务正确性由下游任务的可执行门禁与集成验证任务兜底）。",
                "PASS = 本阶段跨任务一致；FAIL = 发现需修复的问题——报告会显眼上报用户，由用户决定是否暂停处理；",
                "FAIL 时请在报告里列出问题与建议的修复任务。",
              ].join("\n"),
              description: `里程碑审查: Phase ${phase.name}`,
              workdir: ".",
              spec_hash: execution.graph_hash ?? taskGraphHash(graph),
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
      const phaseInFlightCount = (graph.phases ?? []).filter((phase) => {
        const phaseRuntime = runtime.phases[String(phase.id)]
        return phaseRuntime && phaseDispatch(phaseRuntime) !== undefined
      }).length
      const inFlightCount = tasks.filter((task) => taskDispatch(task.runtime) !== undefined).length + phaseInFlightCount
      // Reactor 不再对 completed execution 做对账；已签发的里程碑必须先退出在途态，否则会永久冻结。
      const canFinalize = allSucceeded && phaseInFlightCount === 0 && unapprovedPhases.length === 0
      // Accepted phase milestones are observations, separate from final completion.
      if (mode === "active" && !canFinalize) {
        for (const phase of graph.phases ?? []) {
          const phaseTasks = tasks.filter((task) => task.phase === phase.id)
          if (phaseTasks.length === 0 || !phaseTasks.every((task) => task.runtime.state.kind === "completed")) continue
          if (
            phase.milestone_review &&
            (runtime.phases[String(phase.id)]?.state.kind !== "satisfied" ||
              runtime.phases[String(phase.id)]?.review_verdict !== "PASS")
          )
            continue
          // Commit with runtime and use the durable outbox key even after delivery
          // or process restart. This observes acceptance; it never gates dispatch.
          outbox.push({
            kind: "notify_main",
            notification_id: `${execution.id}:phase:${phase.id}:completed`,
            message_id: MessageID.ascending(),
            session_id: execution.root_session_id,
            status: "running",
            summary: `阶段 ${phase.name} 已完成并通过验收`,
            text: [
              `<coordinator-event execution="${execution.id}" status="running">`,
              `阶段 ${phase.name}（Phase ${phase.id}）已完成，${phaseTasks.length}/${phaseTasks.length} 个任务已通过既有验收门禁。`,
              ...(phase.milestone_review ? ["该阶段里程碑顾问审查结论：PASS。"] : []),
              ...phaseTasks.map((task) => `- ${task.id} ${task.title}`),
              "这是阶段完成通知，不代表整个 Workflow 已完成。请向用户简要汇报该阶段成果；后续调度仍由原执行系统推进。",
              "</coordinator-event>",
            ].join("\n"),
          })
        }
      }

      const canProgress = actions.length > 0 || inFlightCount > 0
      const stalled = !canProgress && !canFinalize

      // description prefix is diagnostic only. The prompt sentinel is claimed atomically by task,
      // then copied into structured job metadata for reconciliation.
      for (const a of actions) {
        if (!a.description.startsWith(`[${a.dispatch_key}]`)) a.description = `[${a.dispatch_key}] ${a.description}`
        const sentinel = `<!--dispatch:${a.dispatch_key}-->`
        a.prompt = [sentinel, ...a.prompt.split("\n").filter((line) => line !== sentinel)].join("\n")
      }

      // Events commit with the runtime revision. JSONL is no longer a recovery authority.
      for (const a of actions.filter((action) => !durableActionKeys.has(action.dispatch_key)))
        events.push({
          type: "dispatch",
          action: a.action,
          task_id: a.task_id,
          key: a.dispatch_key,
          subagent: a.subagent_type,
          description: a.description,
        })
      for (const e of escalations) events.push({ type: "escalate", task_id: e.task_id, detail: e.detail.slice(0, 300) })
      for (const advisory of advisories)
        events.push({ type: "advisory", task_id: advisory.task_id, detail: advisory.detail.slice(0, 300) })
      for (const n of ingestNotes) {
        if (transientIngestNotes.has(n)) continue
        events.push({ type: "reconcile", note: n })
      }
      events.push({
        type: "tick",
        total: graph.tasks.length,
        completed: tasks.filter((task) => taskPublicStatus(task.runtime) === "completed").length,
        running: runningCount,
        pending: pendingCount,
        blocked: blockedCount,
        actions: actions.length,
      })
      if (invalidSpecRepairs.length > 0 && canProgress && mode === "active") {
        const fingerprint = createHash("sha256")
          .update(invalidSpecRepairs.map((item) => `${item.task_id}:${item.spec_hash}`).join("|"))
          .digest("hex")
          .slice(0, 16)
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:invalid-spec:${fingerprint}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "blocked",
          text: [
            `<coordinator-event execution="${execution.id}" status="blocked">`,
            `${invalidSpecRepairs.length} 个任务被 reviewer 判定为 invalid_spec；其余可运行任务继续推进。`,
            ...invalidSpecRepairs.map((item) => `- ${item.task_id} ${item.title}: ${item.reason}`),
            "解决方式是修订这些任务的验收范围或依赖并重新发布任务图。只有本任务规格实际变化才会自动解冻；clarify/resume/retry_task 不会解冻 invalid_spec。",
            "请报告上述具体问题与解决选项，等待用户指令；不要自主查询状态、派发 Architect、修改任务图或重试。",
            "</coordinator-event>",
          ].join("\n"),
        })
      }
      if (advisories.length > 0 && mode === "active") {
        const fingerprint = createHash("sha256")
          .update(advisories.map((item) => `${item.task_id}:${item.detail}`).join("|"))
          .digest("hex")
          .slice(0, 16)
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:advisory:${fingerprint}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "warning",
          text: [
            `<coordinator-event execution="${execution.id}" status="warning">`,
            `本轮有 ${advisories.length} 条非阻塞里程碑顾问意见，调度继续推进。`,
            ...advisories.map(
              (item) => `- ${item.task_id} ${item.title}:\n${item.detail}`,
            ),
            "请报告本次顾问意见及其非阻塞性质，等待用户决定是否暂停或修订任务图；不要自主查询状态、暂停或派发任务。",
            "</coordinator-event>",
          ].join("\n"),
        })
      }
      if (canFinalize && mode === "active") {
        const unresolved = (graph.phases ?? []).filter((phase) =>
          phase.milestone_review && runtime.phases[String(phase.id)]?.review_verdict !== "PASS")
        const excerptBudget = Math.floor(
          16_000 / (completedCount + (graph.phases ?? []).filter((phase) => phase.milestone_review).length),
        )
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:completed`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status: "completed",
          summary: `Workflow "${execution.label ?? execution.id}" 执行完成：${completedCount}/${tasks.length} 任务通过${cancelledCount ? `，${cancelledCount} 项取消` : ""}${unresolved.length ? `；${unresolved.length} 个阶段审查未确认通过` : ""}`,
          text: [
            `<coordinator-event execution="${execution.id}" status="completed">`,
            `执行实例 ${execution.id} 已完成，${completedCount}/${tasks.length} 个任务已通过各自验收门禁${cancelledCount > 0 ? `，${cancelledCount} 个任务被用户取消` : ""}。`,
            `项目产物根目录：${worktree}`,
            ...(unresolved.length ? [
              `质量状态：${unresolved.map((phase) => phase.name).join("、")} 的顾问审查问题尚未关闭；请在交付汇报开头说明，不能称为质量全部通过。`,
              "风险披露、任务 PASS 和执行完成都不等于修复确认。下面的完整审查报告为尚待处理的依据。",
            ] : []),
            "以下为已完成任务的项目产物与过审交接记录；验证方式仅说明门禁类型，具体命令、结果及风险以交接原文为据，未提供或被截断的信息不得推断为通过或无风险。",
            ...tasks
              .filter((task) => taskPublicStatus(task.runtime) === "completed")
              .flatMap((task) => {
                const handoff = readTaskHandoff(execution.directory, task.id)
                const verification = task.verification_mode ?? "human_judgment"
                const declared = task.outputs ?? []
                const outputs = declared.slice(0, 12).flatMap((output) => {
                  try {
                    // Outputs are project-root relative; workdir only controls the
                    // task's shell cwd and must not be prepended a second time.
                    // A directory declaration is itself a useful delivery path;
                    // don't traverse its entire tree merely to compose a notice.
                    const directory = /[/\\]$/.test(output) && !/[*?\[\]{}()]/.test(output)
                    const files = expandOutputs(worktree, [directory ? output.replace(/[/\\]+$/, "") || "." : output])
                    return files.length === 0
                      ? [`  项目产物：声明 ${output} 未匹配到现存文件，当前交付文件未提供。`]
                      : [
                          ...files.slice(0, 3).map((file) => {
                            const absolute = path.resolve(worktree, file)
                            const stat = fs.statSync(absolute, { throwIfNoEntry: false })
                            return directory
                              ? `  项目产物目录：${absolute}${stat?.isDirectory() ? "（内容位于此声明目录，未逐文件展开）" : "（当前目录不存在，不能确认交付）"}`
                              : `  项目产物：${absolute}${stat?.isFile() ? "" : "（当前文件不存在，不能确认交付）"}`
                          }),
                          ...(files.length > 3
                            ? [`  声明 ${output} 另有 ${files.length - 3} 个匹配文件未展示，其余输出仍位于此声明范围。`]
                            : []),
                        ]
                  } catch {
                    // Legacy or externally removed outputs must not abort the
                    // completion event or turn audit paths into deliverables.
                    return ["  项目产物：有声明路径无法安全解析为项目文件，未提供可确认的交付路径。"]
                  }
                })
                return [
                  `- ${task.id} ${task.title}`,
                  `  任务工作目录：${path.resolve(worktree, effectiveTaskWorkdir(task))}`,
                  `  验证方式：${verification}（${getModeGate(verification).label}）`,
                  ...(outputs.length > 0 ? outputs : ["  项目产物：未声明输出文件。"]),
                  ...(declared.length > 12
                    ? [`  另有 ${declared.length - 12} 项输出声明未展示；以上路径清单并非全部产物。`]
                    : []),
                  ...(handoff && handoff !== "（worker 未提供文字摘要）"
                    ? [
                        "  过审交接摘要（含原文提供的验证证据及遗留事项）：",
                        ...handoffExcerpt(
                          handoff,
                          Math.min(2400, excerptBudget),
                          "…（交接摘要已截断；未展示的验证结果及风险未提供，不得推断）",
                        ),
                      ]
                    : ["  过审交接摘要及具体验证证据：未提供；不能仅凭完成状态声称某项测试通过或没有遗留风险。"]),
                ]
              }),
            ...tasks.flatMap((task) =>
              task.runtime.state.kind === "cancelled"
                ? [`- 已取消（未交付）：${task.id} ${task.title}；原因：${task.runtime.state.reason || "未提供"}`]
                : [],
            ),
            ...(graph.phases ?? [])
              .filter((phase) => phase.milestone_review)
              .flatMap((phase) => {
                const review = runtime.phases[String(phase.id)]
                const verdict = review?.state.kind === "satisfied" ? (review.review_verdict ?? "UNKNOWN") : "UNKNOWN"
                const report =
                  review?.state.kind === "satisfied" && review.review_verdict
                    ? jobs
                        .filter(
                          (job) =>
                            job.status === "completed" &&
                            job.metadata?.coordinator_role === "architect" &&
                            job.metadata?.coordinator_task === `phase-${phase.id}`,
                        )
                        .sort((a, b) => b.started_at - a.started_at)[0]?.output
                    : undefined
                return [
                  `- 阶段 ${phase.name} 顾问审查：${verdict}。${
                    verdict === "PASS"
                      ? "已明确通过。"
                      : verdict === "FAIL"
                        ? "发现的问题没有已修复的确认；该审查为非阻塞顾问意见，整体完成不代表这些问题已解决。"
                        : "未提供明确通过结论；该审查为非阻塞顾问意见，不能将阶段状态视为审查通过。"
                  }`,
                  ...(verdict !== "PASS" && report
                    ? milestoneReport(execution, phase.id, report, Math.min(8_000, excerptBudget), review).lines
                    : verdict !== "PASS"
                      ? ["  具体顾问报告：未提供。"]
                      : []),
                ]
              }),
            "请依据本次完成事件向用户给出交付摘要：完成内容、正式产物路径、已有验证证据和剩余风险。不要自主查询状态或重新派发任务；进一步操作等待用户指令。",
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
            `本轮有 ${escalations.length} 条需人工关注的事项（其余任务仍在推进，调度未停）。`,
            ...escalations.map(
              (item) =>
                `- ${item.task_id} ${item.title}${item.code ? ` [${item.code}]` : " [里程碑顾问意见]"}: ${item.detail.slice(0, 300).replace(/\n/g, " ")}`,
            ),
            escalations.some((item) => item.code === "needs_input")
              ? "needs_input：把任务标题、具体问题和阻塞原因一起问用户；保留 question 澄清交互，收到用户答复后才调用 coordinator_control clarify_task。禁止让用户去面板点击澄清。"
              : "",
            escalations.some((item) =>
              [
                "infrastructure",
                "production_failed",
                "missing_output",
                "unchanged_output",
                "missing_evidence",
                "review_failed",
              ].includes(item.code ?? ""),
            )
              ? "可重试故障：先呈现根因，由用户决定 retry_task（可附补充说明）或让 Architect 修订错误规格。"
              : "",
            escalations.some((item) => item.code === "dependency_cancelled")
              ? "dependency_cancelled：不能靠澄清恢复；修订依赖或发布替代任务需要用户指令。"
              : "",
            "请报告本次事件的具体问题，等待用户答复或操作指令；不要自主查询状态、派发、重试，也不要干预其余在途任务。",
            "</coordinator-event>",
          ]
            .filter(Boolean)
            .join("\n"),
        })
      } else if (stalled && mode === "active" && !unapprovedPhases.some((phase) => {
        const members = tasks.filter((task) => task.phase === phase.id)
        return members.length > 0 && members.every((task) => ["completed", "cancelled"].includes(task.runtime.state.kind))
      })) {
        const blockedTasks = tasks.filter((task) => task.runtime.state.kind === "blocked")
        const invalidSpecTasks = blockedTasks.filter(
          (task) => task.runtime.state.kind === "blocked" && task.runtime.state.code === "invalid_spec",
        )
        const clarificationTasks = blockedTasks.filter(
          (task) =>
            task.runtime.state.kind === "blocked" &&
            (task.runtime.state.code === undefined || task.runtime.state.code === "needs_input"),
        )
        const retryableTasks = blockedTasks.filter(
          (task) =>
            task.runtime.state.kind === "blocked" &&
            [
              "infrastructure",
              "production_failed",
              "missing_output",
              "unchanged_output",
              "missing_evidence",
              "review_failed",
            ].includes(task.runtime.state.code ?? ""),
        )
        const dependencyTasks = blockedTasks.filter(
          (task) => task.runtime.state.kind === "blocked" && task.runtime.state.code === "dependency_cancelled",
        )
        const detail = blockedTasks
          .map((task) => `${task.id} ${task.title}: ${taskBlockedReason(task.runtime) ?? "原因未记录"}`)
          .join("\n")
        const incident = tasks.map((task) => `${task.id}:${task.runtime.revision}:${task.runtime.state.kind}`).join("|")
        const fingerprint = createHash("sha256").update(`${incident}\n${detail}`).digest("hex").slice(0, 16)
        const status = blockedTasks.length > 0 ? "blocked" : "failed"
        outbox.push({
          kind: "notify_main",
          notification_id: `${execution.id}:${status}:${fingerprint}`,
          message_id: MessageID.ascending(),
          session_id: execution.root_session_id,
          status,
          text: [
            `<coordinator-event execution="${execution.id}" status="${status}">`,
            blockedTasks.length > 0
              ? `执行当前无法继续推进，存在 ${blockedTasks.length} 个 blocked 任务（${clarificationTasks.length} 个待补充信息、${retryableTasks.length} 个可重试故障、${invalidSpecTasks.length} 个规格越界、${dependencyTasks.length} 个依赖已取消）。`
              : "执行已停滞，当前没有可派发任务或在途任务。",
            detail,
            clarificationTasks.length > 0
              ? "needs_input / 遗留无代码任务：本回合直接调用 question，把任务标题、具体问题和阻塞原因一起问用户；答复后调用 coordinator_control clarify_task 恢复。禁止让用户去面板点击澄清。"
              : "",
            retryableTasks.length > 0
              ? "可重试故障：呈现 blockedReason，由用户决定 retry_task（可附补充说明）或由 Architect 修订错误规格；clarify_task 不会假装解冻。"
              : "",
            dependencyTasks.length > 0
              ? "dependency_cancelled：修订依赖或发布替代任务需要用户指令，不能靠澄清或盲目重试恢复。"
              : "",
            invalidSpecTasks.length > 0
              ? "invalid_spec 任务不能用 clarify/resume/retry_task 解冻；用户确认修订任务验收范围或依赖并重新发布任务图后，规格实际变化才会自动复审或重产。"
              : "",
            "请报告本次事件的具体阻塞原因与解决选项，等待用户答复或操作指令；不要自主查询状态、派发或重试。禁止绕过状态机直接派 worker/reviewer。",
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
        ...(canFinalize && mode === "active" ? { execution_status: "completed" as const } : {}),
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
      if (canFinalize && mode === "active") execution.status = "completed"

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
        lines.push('本轮只对账在途结果、不签发任何新派发；恢复调度需 coordinator_control({action:"resume"})。')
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
        lines.push(`- 并发上限 ${execution.max_concurrency}：本轮暂缓 ${deferredCount} 个就绪任务，下轮自动补位`)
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
        const invalidSpecTasks = blockedTasks.filter(
          (task) => task.runtime.state.kind === "blocked" && task.runtime.state.code === "invalid_spec",
        )
        const clarificationTasks = blockedTasks.filter(
          (task) => task.runtime.state.kind === "blocked" && task.runtime.state.code !== "invalid_spec",
        )
        if (blockedTasks.length === 0 && canFinalize) {
          lines.push("## 所有任务已完成")
        } else {
          lines.push("## ⛔ 停止调度 —— 返回 Main Agent（需要用户介入）")
          lines.push("")
          if (clarificationTasks.length > 0) {
            lines.push(`### 由 Main 直接询问用户（${clarificationTasks.length} 个 blocked）`)
            lines.push(
              // 与 main.txt / scheduler.txt 对齐：scheduler 是只读顾问、禁止调 coordinator_tick，
              // 解冻动作由 Main 自己做（此前这里让"重新派发 scheduler 传 resume"，三处文本互相矛盾）。
              "**不要把它们当作 task 派发，也不要让用户去面板点击澄清**。Main 必须在本回合用 question 向用户逐项询问，拿到答复后直接调用 " +
                'coordinator_control({action:"clarify_task", task_id, clarification}) 解冻（Reactor 会接续调度）。',
            )
            for (const task of clarificationTasks) {
              lines.push(`\n#### ${task.id} — ${task.title}`)
              lines.push(taskBlockedReason(task.runtime) ?? "（原因未记录）")
            }
            lines.push("")
          }
          if (invalidSpecTasks.length > 0) {
            lines.push(`### 待 Architect 修订规格（${invalidSpecTasks.length} 个 invalid_spec）`)
            lines.push(
              "clarify/resume/retry_task 不会解冻这些任务；修订本任务的验收范围或依赖并重新发布任务图后，调度器会自动复审或重产。",
            )
            for (const task of invalidSpecTasks) {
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
