import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { BackgroundJob } from "@/background/job"
import { getDomainProfile, type ProfileTask } from "./domain-profile"
import fs from "fs"
import path from "path"

const STATE_FILE = ".air/local/state/scheduler-state.json"

function readState(projectDir: string): Record<string, unknown> {
  const filePath = path.join(projectDir, STATE_FILE)
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"))
  } catch {
    return { tasks: [], activeJobs: [], lastActivity: Date.now(), wave: 0 }
  }
}

function writeState(projectDir: string, state: Record<string, unknown>): void {
  const filePath = path.join(projectDir, STATE_FILE)
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = filePath + ".tmp"
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8")
  fs.renameSync(tmp, filePath)
}

// --- coordinator_listen ---

const ListenParams = Schema.Struct({
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description: "Wait timeout in milliseconds, default 600000 (10 minutes)",
  }),
})

type ListenMetadata = {
  completedCount?: number
  timedOutCount?: number
}

export const CoordinatorListenTool = Tool.define(
  "coordinator_listen",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service

    return {
      description:
        "Wait for background Worker tasks to complete and return their results. Used by the Scheduler to monitor Worker progress.",
      parameters: ListenParams,
      execute: (params: Schema.Schema.Type<typeof ListenParams>, _ctx: Tool.Context<ListenMetadata>) =>
        Effect.gen(function* () {
          const timeout = params.timeout_ms ?? 600_000
          const jobs = yield* background.list()
          const activeJobs = jobs.filter((j) => j.status === "running")

          if (activeJobs.length === 0) {
            return {
              title: "coordinator_listen",
              metadata: {} as ListenMetadata,
              output: "没有活跃的后台任务。",
            }
          }

          const results: Array<{ id: string; status: string; output?: string; error?: string }> = []
          for (const job of activeJobs) {
            const waitResult = yield* background.wait({ id: job.id, timeout })
            if (waitResult.timedOut) {
              results.push({ id: job.id, status: "timeout" })
            } else if (waitResult.info) {
              results.push({
                id: job.id,
                status: waitResult.info.status,
                output: waitResult.info.output,
                error: waitResult.info.error,
              })
            }
          }

          const completed = results.filter((r) => r.status !== "timeout" && r.status !== "running")
          const timedOut = results.filter((r) => r.status === "timeout")
          const lines: string[] = []

          if (completed.length > 0) {
            lines.push(`## 已完成的任务 (${completed.length})`)
            for (const r of completed) {
              lines.push(`\n### ${r.id} — ${r.status}`)
              if (r.status === "completed" && r.output) lines.push(r.output.slice(0, 2000))
              if (r.status === "error" && r.error) lines.push(`错误: ${r.error.slice(0, 1000)}`)
            }
          }
          if (timedOut.length > 0) {
            lines.push(`\n## 超时的任务 (${timedOut.length})`)
            for (const r of timedOut) lines.push(`- ${r.id}: 仍在运行中`)
          }

          return {
            title: "coordinator_listen",
            metadata: { completedCount: completed.length, timedOutCount: timedOut.length },
            output: lines.join("\n") || "等待超时，无任务完成。",
          }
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
      description: "Query all background Worker tasks and return their current status.",
      parameters: StatusParams,
      execute: (_params: Schema.Schema.Type<typeof StatusParams>, _ctx: Tool.Context<StatusMetadata>) =>
        Effect.gen(function* () {
          const jobs = yield* background.list()

          if (jobs.length === 0) {
            return {
              title: "coordinator_status",
              metadata: {} as StatusMetadata,
              output: "当前没有后台任务。",
            }
          }

          const lines: string[] = [`## 后台任务状态 (${jobs.length})`, ""]
          for (const job of jobs) {
            const elapsed = job.started_at ? Math.round((Date.now() - job.started_at) / 1000) : 0
            lines.push(`- **${job.title ?? job.id}** — ${job.status} (${elapsed}s)`)
            if (job.status === "error" && job.error) lines.push(`  错误: ${job.error.slice(0, 200)}`)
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

// --- coordinator_save_state ---

const SaveStateParams = Schema.Struct({
  state: Schema.String.annotate({
    description: "JSON-formatted scheduler state",
  }),
})

export const CoordinatorSaveStateTool = Tool.define(
  "coordinator_save_state",
  Effect.gen(function* () {
    return {
      description: "Save scheduler state to disk (.air/local/state/scheduler-state.json) for crash recovery.",
      parameters: SaveStateParams,
      execute: (params: Schema.Schema.Type<typeof SaveStateParams>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const worktree = (ctx.extra?.worktree as string | undefined) ?? process.cwd()
          const parsed = JSON.parse(params.state)
          parsed.lastActivity = Date.now()
          writeState(worktree, parsed)
          return {
            title: "coordinator_save_state",
            metadata: {},
            output: "调度状态已保存。",
          }
        }),
    } satisfies Tool.DefWithoutID<typeof SaveStateParams, Record<string, never>>
  }),
)

// --- coordinator_load_state ---

const LoadStateParams = Schema.Struct({})

export const CoordinatorLoadStateTool = Tool.define(
  "coordinator_load_state",
  Effect.gen(function* () {
    return {
      description: "Load scheduler state from disk (.air/local/state/scheduler-state.json) for crash recovery.",
      parameters: LoadStateParams,
      execute: (_params: Schema.Schema.Type<typeof LoadStateParams>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const worktree = (ctx.extra?.worktree as string | undefined) ?? process.cwd()
          const state = readState(worktree)
          return {
            title: "coordinator_load_state",
            metadata: {},
            output: JSON.stringify(state, null, 2),
          }
        }),
    } satisfies Tool.DefWithoutID<typeof LoadStateParams, Record<string, never>>
  }),
)

// --- coordinator_tick ---

interface TaskGraphTask extends ProfileTask {
  id: string
  type: string
  title: string
  description?: string
  status: "pending" | "running" | "pending_review" | "completed" | "failed" | "blocked"
  phase?: number
  dependencies?: Array<string | { task_id: string; type?: string }>
  retry_count?: number
}

interface TaskGraph {
  version?: number
  /** 领域画像 id（education / competition / curriculum ...），缺省 education。 */
  profile?: string
  tasks: TaskGraphTask[]
  phases?: Array<{
    id: number
    name: string
    milestone_review?: boolean
    milestone_review_count?: number
    milestone_satisfied?: boolean
  }>
  architect_dispatch_total?: number
}

interface TickResult {
  task_id: string
  worker_type: string
  status: string
  /** Worker 产出的原文，供领域画像做证据门禁。 */
  output_text?: string
}

function readTaskGraph(projectDir: string): TaskGraph | null {
  const filePath = path.join(projectDir, ".air", "shared", "plan", "task-graph.json")
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"))
  } catch {
    return null
  }
}

function writeTaskGraph(projectDir: string, graph: TaskGraph): void {
  const filePath = path.join(projectDir, ".air", "shared", "plan", "task-graph.json")
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = filePath + ".tmp"
  fs.writeFileSync(tmp, JSON.stringify(graph, null, 2), "utf-8")
  fs.renameSync(tmp, filePath)
}

function getDependencyIds(task: TaskGraphTask): string[] {
  if (!task.dependencies) return []
  return task.dependencies.map((d) => (typeof d === "string" ? d : d.task_id))
}

// --- 降级检测（领域无关，留在调度器）---
// 正常流程走确定性状态机；这里只做「Worker 是否以降级措辞蒙混完成」的通用检测。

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

const TickParams = Schema.Struct({
  results: Schema.optional(Schema.String).annotate({
    description:
      'JSON array of completed task results: [{"task_id":"t-001","worker_type":"worker","status":"completed","output_text":"..."}]',
  }),
})

type TickMetadata = {
  actions?: number
  readyTasks?: number
  transitions?: number
}

export const CoordinatorTickTool = Tool.define(
  "coordinator_tick",
  Effect.gen(function* () {
    return {
      description: [
        "确定性调度引擎：读取 task-graph.json，处理已完成任务的状态转换，",
        "找出下一批可调度的任务（DAG 入度=0），返回结构化行动清单。",
        "领域相关的产出/审查/证据规则由 domain-profile 提供，调度器本身领域无关。",
      ].join(""),
      parameters: TickParams,
      execute: (params: Schema.Schema.Type<typeof TickParams>, ctx: Tool.Context<TickMetadata>) =>
        Effect.gen(function* () {
          const worktree = (ctx.extra?.worktree as string | undefined) ?? process.cwd()

          const graph = readTaskGraph(worktree)
          if (!graph || !graph.tasks?.length) {
            return {
              title: "coordinator_tick",
              metadata: {} as TickMetadata,
              output: "task-graph.json 不存在或无任务。请先派发 architect 进行课程/试卷结构设计。",
            }
          }

          const profile = getDomainProfile(graph.profile)
          const taskMap = new Map(graph.tasks.map((t) => [t.id, t]))
          const actions: Array<{
            action: string
            task_id: string
            subagent_type: string
            prompt: string
            description: string
          }> = []

          // Phase 1: 处理已完成结果 —— 状态机转换
          let transitions = 0
          if (params.results) {
            const results: TickResult[] = JSON.parse(params.results)
            for (const result of results) {
              const task = taskMap.get(result.task_id)
              if (!task) continue

              transitions++

              // architect 里程碑审查结果
              if (result.worker_type === "architect") {
                const phaseMatch = result.task_id.match(/^phase-(\d+)$/)
                if (phaseMatch && graph.phases) {
                  const phaseId = parseInt(phaseMatch[1], 10)
                  const phaseObj = graph.phases.find((p) => p.id === phaseId)
                  if (phaseObj) phaseObj.milestone_satisfied = true
                }
                continue
              }

              if (result.worker_type === "worker" && result.status === "completed") {
                // Gate A: 通用降级措辞检测
                if (result.output_text) {
                  const fallbackHits = detectFallbackKeywords(result.output_text)
                  if (fallbackHits.length > 0) {
                    const retryCount = task.retry_count ?? 0
                    const budget = task.constraints?.retry_budget ?? 3
                    if (retryCount < budget) {
                      task.retry_count = retryCount + 1
                      task.status = "pending"
                      actions.push({
                        action: "dispatch_rework",
                        task_id: task.id,
                        subagent_type: "worker",
                        prompt: profile.buildReworkPrompt(task, `检测到降级措辞: ${fallbackHits.join(", ")}`),
                        description: `退回重做（降级措辞: ${fallbackHits.slice(0, 3).join(", ")}）`,
                      })
                    } else {
                      task.status = "blocked"
                    }
                    continue
                  }
                }
                // Gate B: 领域证据门禁（题目类需独立验题等）
                const evidence = profile.checkWorkerEvidence(task, result.output_text ?? "")
                if (!evidence.ok) {
                  task.status = "running"
                  actions.push({
                    action: "dispatch_worker",
                    task_id: task.id,
                    subagent_type: "worker",
                    prompt: evidence.reworkPrompt ?? profile.buildWorkerPrompt(task),
                    description: `补充证据: ${task.title}（${evidence.reason ?? ""}）`,
                  })
                  continue
                }
                // 通过 → 进入审查
                task.status = "pending_review"
                actions.push({
                  action: "dispatch_reviewer",
                  task_id: task.id,
                  subagent_type: "reviewer",
                  prompt: profile.buildReviewPrompt(task, result.task_id),
                  description: `审查: ${task.title}`,
                })
              } else if (result.worker_type === "worker" && result.status === "failed") {
                const retryCount = task.retry_count ?? 0
                const budget = task.constraints?.retry_budget ?? 3
                if (retryCount < budget) {
                  task.retry_count = retryCount + 1
                  task.status = "pending"
                  actions.push({
                    action: "dispatch_rework",
                    task_id: task.id,
                    subagent_type: "worker",
                    prompt: profile.buildReworkPrompt(task, `生产失败，第 ${retryCount + 1}/${budget} 次返工`),
                    description: `返工: ${task.title}`,
                  })
                } else {
                  task.status = "blocked"
                }
              } else if (result.worker_type === "reviewer" && result.status === "completed") {
                // Gate C: 审查报告合格性门禁
                const review = profile.checkReviewReport(task, result.output_text ?? "")
                if (!review.ok) {
                  task.status = "pending_review"
                  actions.push({
                    action: "dispatch_reviewer",
                    task_id: task.id,
                    subagent_type: "reviewer",
                    prompt: review.reReviewPrompt ?? profile.buildReviewPrompt(task, result.task_id),
                    description: `重审（${review.reason ?? "报告不合格"}）`,
                  })
                  continue
                }
                task.status = "completed"
              } else if (result.worker_type === "reviewer" && result.status === "failed") {
                const retryCount = task.retry_count ?? 0
                if (retryCount < 2) {
                  task.retry_count = retryCount + 1
                  task.status = "pending_review"
                  actions.push({
                    action: "dispatch_reviewer",
                    task_id: task.id,
                    subagent_type: "reviewer",
                    prompt: profile.buildReviewPrompt(task, result.task_id),
                    description: `重审: ${task.title}`,
                  })
                } else {
                  task.status = "blocked"
                }
              }
            }
          }

          // Phase 2: 找出就绪任务（DAG 入度=0，依赖全部 completed）
          const readyTasks: TaskGraphTask[] = []
          for (const task of graph.tasks) {
            if (task.status !== "pending") continue
            const depIds = getDependencyIds(task)
            const allDepsCompleted = depIds.every((id) => taskMap.get(id)?.status === "completed")
            if (allDepsCompleted) readyTasks.push(task)
          }

          for (const task of readyTasks) {
            task.status = "running"
            actions.push({
              action: "dispatch_worker",
              task_id: task.id,
              subagent_type: "worker",
              prompt: profile.buildWorkerPrompt(task),
              description: task.title,
            })
          }

          // Phase 3: 阶段里程碑审查（每阶段最多 2 次，全局最多 5 次）
          let milestonePhase: number | undefined
          if (graph.phases) {
            const totalArchitectDispatch = graph.architect_dispatch_total ?? 0
            for (const phase of graph.phases) {
              if (!phase.milestone_review) continue
              if (phase.milestone_satisfied) continue
              const phaseDispatchCount = phase.milestone_review_count ?? 0
              if (phaseDispatchCount >= 2) continue
              if (totalArchitectDispatch >= 5) continue
              const phaseTasks = graph.tasks.filter((t) => t.phase === phase.id)
              const allDone = phaseTasks.every((t) => t.status === "completed")
              const anyRunning = phaseTasks.some((t) => t.status === "running" || t.status === "pending_review")
              if (allDone && phaseTasks.length > 0) {
                milestonePhase = phase.id
                phase.milestone_review_count = phaseDispatchCount + 1
                graph.architect_dispatch_total = totalArchitectDispatch + 1
                actions.push({
                  action: "milestone_review",
                  task_id: `phase-${phase.id}`,
                  subagent_type: "architect",
                  prompt: [
                    `## 里程碑审查: Phase ${phase.id} — ${phase.name}`,
                    "",
                    `本阶段共 ${phaseTasks.length} 个任务，全部已完成。`,
                    "请执行里程碑审查，检查跨单元的能力点覆盖一致性、难度梯度与标准对齐。",
                    "",
                    "### 本阶段任务",
                    ...phaseTasks.map((t) => `- ${t.id}: ${t.title}`),
                  ].join("\n"),
                  description: `里程碑审查: Phase ${phase.name}`,
                })
              }
              if (anyRunning) break
            }
          }

          // Phase 4: 整体完成检查
          const allCompleted = graph.tasks.every((t) => t.status === "completed" || t.status === "blocked")
          const pendingCount = graph.tasks.filter((t) => t.status === "pending").length
          const runningCount = graph.tasks.filter((t) => t.status === "running").length
          const blockedCount = graph.tasks.filter((t) => t.status === "blocked").length

          writeTaskGraph(worktree, graph)
          const state = readState(worktree)
          state.lastActivity = Date.now()
          state.pendingCount = pendingCount
          state.runningCount = runningCount
          state.blockedCount = blockedCount
          state.milestonePhase = milestonePhase
          state.profile = profile.id
          writeState(worktree, state)

          const lines: string[] = []
          lines.push(`## 调度状态（画像: ${profile.id}）`)
          lines.push(`- 总任务: ${graph.tasks.length}`)
          lines.push(`- 已完成: ${graph.tasks.filter((t) => t.status === "completed").length}`)
          lines.push(`- 运行中: ${runningCount}`)
          lines.push(`- 待调度: ${pendingCount}`)
          lines.push(`- 阻塞: ${blockedCount}`)
          if (graph.phases?.some((p) => p.milestone_review)) {
            lines.push(`- Architect 派发预算: 已用 ${graph.architect_dispatch_total ?? 0}/5（每阶段最多 2 次）`)
          }
          lines.push("")

          if (actions.length > 0) {
            lines.push(`## 行动清单 (${actions.length} 项)`)
            lines.push("")
            lines.push("请按以下清单逐项调用 task 工具派发：")
            lines.push("")
            for (let i = 0; i < actions.length; i++) {
              const a = actions[i]
              lines.push(`### ${i + 1}. ${a.action} — ${a.description}`)
              lines.push(`- task_id: ${a.task_id}`)
              lines.push(`- subagent_type: ${a.subagent_type}`)
              lines.push(`- background: true`)
              lines.push(`- prompt:`)
              lines.push("```")
              lines.push(a.prompt)
              lines.push("```")
              lines.push("")
            }
          }

          if (allCompleted && actions.length === 0) {
            lines.push("## 所有任务已完成")
            if (blockedCount > 0) lines.push(`⚠️ 有 ${blockedCount} 个任务被阻塞，需要人工介入。`)
          }

          if (actions.length === 0 && !allCompleted && runningCount === 0) {
            lines.push("## 无可用行动")
            lines.push("所有就绪任务已派发，等待 Worker 完成。请调用 coordinator_listen 等待结果。")
          }

          return {
            title: `coordinator_tick: ${actions.length} actions`,
            metadata: { actions: actions.length, readyTasks: readyTasks.length, transitions },
            output: lines.join("\n"),
          }
        }),
    } satisfies Tool.DefWithoutID<typeof TickParams, TickMetadata>
  }),
)
