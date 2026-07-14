import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { BackgroundJob } from "@/background/job"
import { loadDomainProfile, getModeGate, isValidVerificationMode, type VerificationMode } from "./domain-profile"
import { InstanceState } from "@/effect/instance-state"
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
          const instance = yield* InstanceState.context
          const worktree = instance.directory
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
          const instance = yield* InstanceState.context
          const worktree = instance.directory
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

interface TaskGraphTask {
  id: string
  type: string
  title: string
  description?: string
  status: "pending" | "running" | "pending_review" | "completed" | "failed" | "blocked"
  phase?: number
  dependencies?: Array<string | { task_id: string; type?: string }>
  /** ECD Evidence Model：本任务的验证方式（流程层据此做证据门禁）。 */
  verification_mode?: VerificationMode
  /** 不透明的领域查表键，指向 <worktree>/.air/domains/<ref>.json。 */
  domain_ref?: string
  acceptance_criteria?: string[]
  scope?: {
    expected_files?: string[]
    denied_paths?: string[]
    preserved_paths?: string[]
  }
  constraints?: {
    retry_budget?: number
  }
  retry_count?: number
  /** Gate C 无效审查报告的重审次数（上限 2，防无限重审循环）。 */
  review_invalid_count?: number
  /** 用户澄清（HITL resume 注入），下次派发时写进生产提示词。 */
  clarification?: string
}

interface TaskGraph {
  version?: number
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
  /** Worker 产出的原文，供证据门禁与降级检测使用。 */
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

const VALID_TASK_STATUSES = ["pending", "running", "pending_review", "completed", "failed", "blocked"] as const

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
    if (!(VALID_TASK_STATUSES as readonly string[]).includes(t.status as string)) {
      fixes.push(`${t.id}: status「${t.status ?? "缺失"}」非法，已归一为 pending`)
      t.status = "pending"
    }
    if (t.verification_mode !== undefined && !isValidVerificationMode(t.verification_mode)) {
      fixes.push(`${t.id}: verification_mode「${t.verification_mode}」不在五枚举内，已清除（按 human_judgment 兜底）`)
      t.verification_mode = undefined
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
function artifactDir(worktree: string, taskId: string): string {
  return path.join(worktree, ".air", "shared", "artifacts", taskId)
}

function buildWorkerPrompt(task: TaskGraphTask, worktree: string): string {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 生产任务：${task.title}`)
  lines.push(`资产类型：${task.type}`)
  lines.push(`验证方式：${gate.label}（${mode}）`)
  if (task.domain_ref) {
    lines.push(`领域：${domain?.display_name ?? task.domain_ref}${domain ? "" : "（⚠️ 未找到该领域知识库，按通用流程生产）"}`)
  }
  lines.push("")
  if (task.description) {
    lines.push("### 说明")
    lines.push(task.description)
    lines.push("")
  }
  if (task.clarification) {
    lines.push("### 用户澄清（必须据此生产；此前因缺此信息而 blocked）")
    lines.push(task.clarification)
    lines.push("")
  }
  const depIds = getDependencyIds(task)
  if (depIds.length > 0) {
    lines.push("### 上游产物（先用 read 读取，再生产）")
    for (const d of depIds) lines.push(`- ${d}: ${artifactDir(worktree, d)}`)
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
  const dir = artifactDir(worktree, task.id)
  lines.push(`- 交付物正文写入：${path.join(dir, "deliverable.md")}（代码用对应扩展名，可多文件，均放此目录）`)
  lines.push(`- 验证证据写入：${path.join(dir, "evidence.md")}（运行输出 / 独立求解 / 来源核对等）`)
  lines.push("- 最终回复**只给**：摘要 + 产物文件清单 + 证据摘录 + 状态（completed/failed/blocked），不要把全文粘进回复。")
  lines.push("")
  lines.push("### 完成证据要求")
  lines.push(`- 本任务按「${gate.label}」验证：${gate.reworkHint}`)
  if (domain?.evidence_spec?.required?.length) {
    lines.push(`- 必需证据：${domain.evidence_spec.required.join("、")}（写入 evidence.md）`)
  }
  lines.push("")
  lines.push("### 通用要求")
  lines.push("- 满足上述验收标准与本领域生产要点；提供对应验证方式的证据。")
  lines.push("- 禁止「先这样 / 以后再改 / 临时方案」等降级措辞。")
  return lines.join("\n")
}

function buildReviewPrompt(task: TaskGraphTask, worktree: string, workerResultRef: string): string {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const lines: string[] = []
  lines.push(`## 审查：${task.title}`)
  lines.push(`验证方式：${gate.label}（${mode}）`)
  lines.push("")
  lines.push("### 产物位置（唯一事实源，用 read 工具逐文件核查）")
  lines.push(artifactDir(worktree, task.id))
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
  lines.push("### 报告落盘（必须）")
  lines.push(`完整审查报告写入：${path.join(artifactDir(worktree, task.id), "review.md")}（调度引擎直接读该文件判定结论），回复中附同样内容。`)
  lines.push("")
  lines.push("### 结论")
  lines.push("单独一行写「审查结论：PASS」或「审查结论：FAIL」（二选一，不得写成「PASS / FAIL」）")
  return lines.join("\n")
}

function buildReworkPrompt(task: TaskGraphTask, errorInfo: string): string {
  return [
    `## 返工：${task.title}`,
    "",
    "### 上一轮问题",
    errorInfo.slice(0, 2000),
    "",
    "### 要求",
    "1. 逐条修正，不得用「先这样/以后再改/临时方案」等降级措辞蒙混。",
    "2. 重新提供对应验证方式的证据。",
    "3. 产物目录**整体重写**（覆盖全部旧文件），不得残留旧版本内容。",
    `4. 本次为第 ${(task.retry_count ?? 0) + 1} 次返工，剩余 ${(task.constraints?.retry_budget ?? 3) - (task.retry_count ?? 0) - 1} 次机会。`,
  ].join("\n")
}

function checkWorkerEvidence(task: TaskGraphTask, outputText: string, worktree: string): EvidenceGateResult {
  const mode: VerificationMode = task.verification_mode ?? "human_judgment"
  const gate = getModeGate(mode)
  // 人工门禁：不卡自动证据，放行进 reviewer 由人最终确认（TODO: 真正的人工阻断状态）
  if (gate.requiresHuman) return { ok: true }
  // Gate B0: 产物落盘门禁 —— 文件是唯一事实源，reviewer 靠它核查
  const dir = artifactDir(worktree, task.id)
  let artifactFiles: string[] = []
  try {
    artifactFiles = fs.readdirSync(dir)
  } catch {
    /* 目录不存在 */
  }
  if (artifactFiles.length === 0) {
    return {
      ok: false,
      reason: "缺产物落盘",
      reworkPrompt: [
        `## 补产物落盘：${task.title}`,
        `产物目录不存在或为空：${dir}`,
        "交付物正文（deliverable.md 或对应扩展名）与验证证据（evidence.md）必须写入该目录，然后重新提交摘要。",
      ].join("\n"),
    }
  }
  // 证据信号检测：消息摘要 + evidence.md 一起参与（避免 2000 字截断误伤）
  let evidenceText = outputText
  try {
    evidenceText += "\n" + fs.readFileSync(path.join(dir, "evidence.md"), "utf-8")
  } catch {
    /* 无 evidence.md，仅按消息文本判 */
  }
  const hasModeEvidence = gate.evidenceSignals.some((re) => re.test(evidenceText))
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const missingDomain = (domain?.evidence_spec?.required ?? []).filter((e) => !evidenceText.includes(e))
  if (!hasModeEvidence || missingDomain.length > 0) {
    const parts: string[] = [`## 补充证据：${task.title}`]
    if (!hasModeEvidence) parts.push(gate.reworkHint)
    if (missingDomain.length > 0) parts.push(`缺少领域必需证据：${missingDomain.join("、")}`)
    parts.push(`证据写入 ${path.join(dir, "evidence.md")}，回复中附摘录。`)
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
  const m = text.match(/审查结论[:：]?\s*(PASS|FAIL)(?!\s*\/)/i)
  if (m) return m[1].toUpperCase() as "PASS" | "FAIL"
  const hasPass = /\bPASS\b/i.test(text)
  const hasFail = /\bFAIL\b/i.test(text)
  if (hasFail && !hasPass) return "FAIL"
  if (hasPass && !hasFail) return "PASS"
  return null
}

function checkReviewReport(task: TaskGraphTask, reportText: string, worktree: string): ReviewGateResult {
  const hasPass = /(?:PASS|审查结论.*PASS|通过.*审查)/i.test(reportText)
  const domain = task.domain_ref ? loadDomainProfile(worktree, task.domain_ref) : null
  const required = domain?.review_report_must_include ?? []
  const missing = required.filter((m) => !reportText.includes(m))
  if (hasPass && missing.length > 0) {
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

const TickParams = Schema.Struct({
  results: Schema.optional(Schema.String).annotate({
    description:
      'JSON array of completed task results: [{"task_id":"t-001","worker_type":"worker","status":"completed|failed|blocked","output_text":"..."}]',
  }),
  resume: Schema.optional(Schema.String).annotate({
    description:
      'JSON array of user clarifications to unblock tasks (HITL resume): [{"task_id":"t-001","clarification":"用户答复原文"}]',
  }),
  import_from: Schema.optional(Schema.String).annotate({
    description:
      "Absolute path to a task-graph JSON located elsewhere; it will be imported (normalized + written) to the canonical path .air/shared/plan/task-graph.json before scheduling. Use once on the first tick instead of manually copying files.",
  }),
})

type TickMetadata = {
  actions?: number
  readyTasks?: number
  transitions?: number
  escalations?: number
  stalled?: boolean
  resumed?: number
}

export const CoordinatorTickTool = Tool.define(
  "coordinator_tick",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    return {
      description: [
        "确定性调度引擎：读取 task-graph.json，处理已完成任务的状态转换，",
        "找出下一批可调度的任务（DAG 入度=0），返回结构化行动清单。",
        "领域无关：证据门禁按任务的 verification_mode，产出/审查提示词运行时注入 domain 知识库。",
      ].join(""),
      parameters: TickParams,
      execute: (params: Schema.Schema.Type<typeof TickParams>, ctx: Tool.Context<TickMetadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const worktree = instance.directory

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
              writeTaskGraph(worktree, imported)
              importNote = `已从 ${params.import_from} 导入任务图到规范路径。`
            } catch (e) {
              return {
                title: "coordinator_tick",
                metadata: {} as TickMetadata,
                output: `导入失败：无法读取/解析 ${params.import_from}：${String(e).slice(0, 300)}`,
              }
            }
          }

          const graph = readTaskGraph(worktree)
          if (!graph || !graph.tasks?.length) {
            const tgPath = path.join(worktree, ".air", "shared", "plan", "task-graph.json")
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

          const schemaFixes = normalizeTaskGraph(graph)

          const taskMap = new Map(graph.tasks.map((t) => [t.id, t]))
          const actions: Array<{
            action: string
            task_id: string
            subagent_type: string
            prompt: string
            description: string
          }> = []
          const escalations: Array<{ task_id: string; title: string; detail: string }> = []

          // Phase 0: HITL resume —— 用户澄清后解冻 blocked 任务（LangGraph Command(resume=) 等价物）
          let resumed = 0
          if (params.resume) {
            const resumes: Array<{ task_id: string; clarification: string }> = JSON.parse(params.resume)
            for (const r of resumes) {
              const task = taskMap.get(r.task_id)
              if (!task) continue
              task.clarification = task.clarification ? `${task.clarification}\n${r.clarification}` : r.clarification
              if (task.status === "blocked") {
                task.status = "pending"
                task.retry_count = 0
                resumed++
              }
            }
          }

          // Phase 1: 处理已完成结果 —— 状态机转换
          let transitions = 0
          const results: TickResult[] = params.results ? JSON.parse(params.results) : []
          if (results.length > 0) {
            for (const result of results) {
              const task = taskMap.get(result.task_id)
              if (!task) continue

              transitions++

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
                      task.status = "running" // 立即随本清单派发；置 pending 会被 Phase 2 重复派发
                      actions.push({
                        action: "dispatch_rework",
                        task_id: task.id,
                        subagent_type: "worker",
                        prompt: buildReworkPrompt(task, `检测到降级措辞: ${fallbackHits.join(", ")}`),
                        description: `退回重做（降级措辞: ${fallbackHits.slice(0, 3).join(", ")}）`,
                      })
                    } else {
                      task.status = "blocked"
                      escalations.push({
                        task_id: task.id,
                        title: task.title,
                        detail: `多次返工后仍含降级措辞（${fallbackHits.join(", ")}），重试预算耗尽，需人工决定。`,
                      })
                    }
                    continue
                  }
                }
                // Gate B: 按 verification_mode 的证据门禁 + 领域必需证据
                const evidence = checkWorkerEvidence(task, result.output_text ?? "", worktree)
                if (!evidence.ok) {
                  task.status = "running"
                  actions.push({
                    action: "dispatch_worker",
                    task_id: task.id,
                    subagent_type: "worker",
                    prompt: evidence.reworkPrompt ?? buildWorkerPrompt(task, worktree),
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
                  prompt: buildReviewPrompt(task, worktree, result.output_text ?? "（无摘要，直接读产物目录核查）"),
                  description: `审查: ${task.title}`,
                })
              } else if (result.worker_type === "worker" && result.status === "failed") {
                const retryCount = task.retry_count ?? 0
                const budget = task.constraints?.retry_budget ?? 3
                if (retryCount < budget) {
                  task.retry_count = retryCount + 1
                  task.status = "running" // 立即随本清单派发；置 pending 会被 Phase 2 重复派发
                  actions.push({
                    action: "dispatch_rework",
                    task_id: task.id,
                    subagent_type: "worker",
                    prompt: buildReworkPrompt(task, `生产失败，第 ${retryCount + 1}/${budget} 次返工`),
                    description: `返工: ${task.title}`,
                  })
                } else {
                  task.status = "blocked"
                  escalations.push({
                    task_id: task.id,
                    title: task.title,
                    detail: `生产多次失败、重试预算耗尽，需人工介入。最后输出摘要：${(result.output_text ?? "").slice(0, 800)}`,
                  })
                }
              } else if (result.worker_type === "worker" && result.status === "blocked") {
                // Worker 主动 blocked（缺信息/歧义）→ 升级 Main，由用户澄清（HITL interrupt）
                task.status = "blocked"
                escalations.push({
                  task_id: task.id,
                  title: task.title,
                  detail: (result.output_text ?? "").slice(0, 1500) || "Worker 报告 blocked 但未附说明。",
                })
              } else if (result.worker_type === "reviewer" && result.status === "completed") {
                // 结论优先读落盘的 review.md（确定性，不依赖 scheduler 转抄）；output_text 仅兜底
                let reportText = result.output_text ?? ""
                try {
                  const fileText = fs.readFileSync(path.join(artifactDir(worktree, task.id), "review.md"), "utf-8")
                  if (fileText.trim()) reportText = fileText
                } catch {
                  /* 无 review.md，按转抄文本判 */
                }
                const verdict = parseReviewVerdict(reportText)
                // Gate C: 审查报告合格性门禁（无明确结论 / 缺领域必含项 = 无效审查，重审上限 2 次）
                const review = checkReviewReport(task, reportText, worktree)
                if (verdict === null || !review.ok) {
                  const invalidCount = task.review_invalid_count ?? 0
                  if (invalidCount < 2) {
                    task.review_invalid_count = invalidCount + 1
                    task.status = "pending_review"
                    actions.push({
                      action: "dispatch_reviewer",
                      task_id: task.id,
                      subagent_type: "reviewer",
                      prompt:
                        review.reReviewPrompt ??
                        [
                          `## 重审（报告无效）：${task.title}`,
                          "上一次审查未给出明确的「审查结论: PASS」或「审查结论: FAIL」。",
                          buildReviewPrompt(task, worktree, "（重审：直接读产物目录核查）"),
                        ].join("\n"),
                      description: `重审（${review.reason ?? "缺少明确 PASS/FAIL 结论"}）`,
                    })
                  } else {
                    task.status = "blocked"
                    escalations.push({
                      task_id: task.id,
                      title: task.title,
                      detail: "连续多次审查报告无效（缺结论或缺必含项），需人工介入。",
                    })
                  }
                  continue
                }
                if (verdict === "FAIL") {
                  // 审查未通过 → 派 worker 携审查报告返工（预算内）
                  const retryCount = task.retry_count ?? 0
                  const budget = task.constraints?.retry_budget ?? 3
                  if (retryCount < budget) {
                    task.retry_count = retryCount + 1
                    task.status = "running"
                    actions.push({
                      action: "dispatch_rework",
                      task_id: task.id,
                      subagent_type: "worker",
                      prompt: buildReworkPrompt(task, `审查未通过（FAIL）。审查报告摘录：\n${reportText.slice(0, 1800)}`),
                      description: `返工（审查 FAIL）: ${task.title}`,
                    })
                  } else {
                    task.status = "blocked"
                    escalations.push({
                      task_id: task.id,
                      title: task.title,
                      detail: `审查多次 FAIL 且重试预算耗尽。最后审查报告摘录：${reportText.slice(0, 800)}`,
                    })
                  }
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
                    prompt: buildReviewPrompt(task, worktree, "（审查中断重试：直接读产物目录核查）"),
                    description: `重审: ${task.title}`,
                  })
                } else {
                  task.status = "blocked"
                  escalations.push({
                    task_id: task.id,
                    title: task.title,
                    detail: "审查多次失败，需人工介入。",
                  })
                }
              } else if (result.worker_type === "reviewer" && result.status === "blocked") {
                task.status = "blocked"
                escalations.push({
                  task_id: task.id,
                  title: task.title,
                  detail: (result.output_text ?? "").slice(0, 1500) || "Reviewer 报告 blocked 但未附说明。",
                })
              }
            }
          }

          // Phase 1.5: 僵尸对账 —— 恢复性 tick（未上报任何结果）且无任何后台任务在跑，
          // 但图中仍有 running/pending_review：这是会话崩溃/重启的遗留，自动重置/重派。
          const zombieNotes: string[] = []
          if (results.length === 0) {
            const jobs = yield* background.list()
            const hasRunningJob = jobs.some((j) => j.status === "running")
            if (!hasRunningJob) {
              for (const task of graph.tasks) {
                if (task.status === "running") {
                  const retryCount = task.retry_count ?? 0
                  const budget = task.constraints?.retry_budget ?? 3
                  if (retryCount < budget) {
                    task.retry_count = retryCount + 1
                    task.status = "pending"
                    zombieNotes.push(`${task.id}: running 但无对应后台任务（会话中断遗留），已重置为 pending 待重派`)
                  } else {
                    task.status = "blocked"
                    escalations.push({
                      task_id: task.id,
                      title: task.title,
                      detail: "任务多次中断、重试预算耗尽，需人工介入。",
                    })
                  }
                } else if (task.status === "pending_review") {
                  actions.push({
                    action: "dispatch_reviewer",
                    task_id: task.id,
                    subagent_type: "reviewer",
                    prompt: buildReviewPrompt(task, worktree, "（审查中断恢复：直接读产物目录核查）"),
                    description: `重派审查（中断恢复）: ${task.title}`,
                  })
                  zombieNotes.push(`${task.id}: pending_review 但无后台任务，已重派 reviewer`)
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

          // 并发上限：一轮最多派 MAX_PARALLEL 个 worker（含已在跑的），其余留在 pending 下轮补位
          const MAX_PARALLEL = 4
          const runningNow = graph.tasks.filter((t) => t.status === "running").length
          const slots = Math.max(0, MAX_PARALLEL - runningNow)
          const deferredCount = Math.max(0, readyTasks.length - slots)
          for (const task of readyTasks.slice(0, slots)) {
            task.status = "running"
            actions.push({
              action: "dispatch_worker",
              task_id: task.id,
              subagent_type: "worker",
              prompt: buildWorkerPrompt(task, worktree),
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
                    "请执行里程碑审查，检查跨任务的一致性、质量与目标对齐；若本领域有具体标准，按领域标准核对。",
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
          writeState(worktree, state)

          const lines: string[] = []
          if (importNote) lines.push(importNote, "")
          lines.push(`## 调度状态`)
          lines.push(`- 总任务: ${graph.tasks.length}`)
          lines.push(`- 已完成: ${graph.tasks.filter((t) => t.status === "completed").length}`)
          lines.push(`- 运行中: ${runningCount}`)
          lines.push(`- 待调度: ${pendingCount}`)
          lines.push(`- 阻塞: ${blockedCount}`)
          if (graph.phases?.some((p) => p.milestone_review)) {
            lines.push(`- Architect 派发预算: 已用 ${graph.architect_dispatch_total ?? 0}/5（每阶段最多 2 次）`)
          }
          if (deferredCount > 0) {
            lines.push(`- 并发上限 ${MAX_PARALLEL}：本轮暂缓 ${deferredCount} 个就绪任务，下轮自动补位`)
          }
          lines.push("")

          if (zombieNotes.length > 0) {
            lines.push(`## ⏱ 会话恢复对账（${zombieNotes.length} 项）`)
            for (const z of zombieNotes) lines.push(`- ${z}`)
            lines.push("")
          }

          if (schemaFixes.length > 0) {
            lines.push(`## ⚠️ 任务图不符合规范，已自动归一（${schemaFixes.length} 处）`)
            for (const f of schemaFixes) lines.push(`- ${f}`)
            lines.push("请把此清单上报 Main：task-graph.json 应由 architect 按规范 schema 生成（字段 id/type/title/description/status/verification_mode/domain_ref/dependencies/phase/acceptance_criteria/constraints）。")
            lines.push("")
          }

          if (escalations.length > 0) {
            lines.push("## ⛔ 需要用户澄清 —— 停止调度，返回 Main Agent")
            lines.push("")
            lines.push(
              "以下任务无法自动推进。**不要把它们当作 task 派发**；停止调度循环，把下列内容原文回传 Main Agent，由 Main 向用户澄清后重新派发。",
            )
            for (const e of escalations) {
              lines.push(`\n### ${e.task_id} — ${e.title}`)
              lines.push(e.detail)
            }
            lines.push("")
          }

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

          const stalled = actions.length === 0 && runningCount === 0 && !allCompleted
          if (actions.length === 0 && runningCount > 0) {
            lines.push("## 等待中")
            lines.push("就绪任务已派发，仍有任务运行中。请调用 coordinator_listen 等待结果。")
          }
          if (stalled && escalations.length === 0) {
            lines.push("## ⛔ 调度停滞 —— 返回 Main Agent")
            lines.push("无可派发任务、也无运行中任务，但仍有未完成任务。逐任务诊断：")
            for (const t of graph.tasks) {
              if (t.status === "completed") continue
              if (t.status === "pending") {
                const unmet = getDependencyIds(t).filter((id) => taskMap.get(id)?.status !== "completed")
                const unknown = unmet.filter((id) => !taskMap.has(id))
                lines.push(
                  `- ${t.id}: ${t.title} — 待依赖: ${unmet.join(", ") || "无（异常）"}${unknown.length ? `；⚠️ 图中不存在的依赖ID: ${unknown.join(", ")}` : ""}`,
                )
              } else {
                lines.push(`- ${t.id}: ${t.title} — status=${t.status}`)
              }
            }
            lines.push("")
            lines.push("处理：停止调度循环，把以上诊断原文回传 Main。**禁止**绕过 coordinator_tick 直接派发任务。")
          }

          return {
            title:
              escalations.length > 0
                ? `coordinator_tick: ${escalations.length} 待澄清 · ${actions.length} actions`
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
          }
        }),
    } satisfies Tool.DefWithoutID<typeof TickParams, TickMetadata>
  }),
)
