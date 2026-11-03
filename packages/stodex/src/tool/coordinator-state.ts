import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { MessageID } from "@/session/schema"
import { isValidVerificationMode, VERIFICATION_MODES, type VerificationMode } from "./domain-profile"
import { openCoordinatorDatabase } from "#coordinator-database"
import type { CoordinatorDatabase } from "./coordinator-database"
import { Effect } from "effect"
import fs from "fs"
import path from "path"
import { ulid } from "ulid"
import { createHash } from "crypto"
import { migrateCoordinatorDatabase } from "./coordinator-migrations"
import { signalCoordinatorProject } from "./coordinator-signal"
import { clampMaxConcurrency } from "@stodex-ai/workflow-engine/concurrency"

export type DispatchRole = "worker" | "reviewer" | "architect"
export type PublicTaskStatus = "pending" | "running" | "pending_review" | "completed" | "blocked" | "cancelled"

type LegacyTaskStatus = PublicTaskStatus | "failed"
type LegacyDispatchRecord = {
  key: string
  role?: DispatchRole
  issued_at: number
  state?: "issued" | "claimed" | "started"
  job_id?: string
  claimed_at?: number
  started_at?: number
}

export interface TaskGraphTask {
  id: string
  type: string
  title: string
  description?: string
  /** 具体执行指令。历史图已广泛使用该字段；必须进入派发文本与规格指纹，不能静默忽略。 */
  prompt?: string
  phase?: number
  dependencies?: Array<string | { task_id: string; type?: string }>
  verification_mode?: VerificationMode
  /**
   * 审查深度——与 verification_mode 正交：verification_mode 管「要什么证据」，这里管「审多深」。
   * - 省略 = "light"：一次审查，以阅读核对为主、不强制独立重跑——质量/速度的均衡默认。
   * - "full"：审查者必须独立重跑取证（G3 探测门禁生效）。
   * - "gates_only"：不派审查，机械门禁通过即完成——只能显式声明（永不默认、永不推断），
   *   且要求有运行时工具调用记录兜底，缺了自动按 light 派审。
   * 任务发生任何质量类失败后由运行时**永久升格 full**（review_escalated，不看本声明）。
   */
  review_mode?: "gates_only" | "light" | "full"
  domain_ref?: string
  acceptance_criteria?: string[]
  /**
   * 本任务要在**项目里**产出的文件，路径相对项目根。这是任务的产出契约，一个字段承担四件事：
   * ① 告诉 worker 产物该落在哪（消灭揣摩）；② 完成时机械校验是否真的产出；
   * ③ 派发前快照/失败回滚的范围；④ 并发任务的文件冲突检测（重叠则串行）。
   *
   * 必填但可为空数组（= 明确声明"不产出项目文件"，如纯调研任务）。
   * 以 `/` 结尾表示目录前缀（该目录下全部归本任务），用于文件名事先不确定的场景。
   */
  outputs?: string[]
  /** Durable internal reports, relative to artifacts/<task-id>/deliverables/. */
  artifact_outputs?: string[]
  constraints?: {
    /** Explicit input contract for independent tasks. Omitted preserves normal upstream context. */
    context_inputs?: string[]
    retry_budget?: number
    /** Worker/Reviewer 的默认工作目录，相对 execution 项目根；省略等价于 "."。 */
    workdir?: string
    /**
     * 本任务/仓库的验证器命令前缀（如 ["bun test", "pytest"]）。执行证据门禁认它为"覆盖变更集"：
     * `bun test` 通过时不会打印产物文件名，纯文本匹配会误判为未覆盖。
     */
    verifiers?: string[]
    /**
     * 显式声明"沿用既有产物"：本任务可能不改动声明的文件（如只做校验、只读分析）。
     * 置 true 后完成闸门不再要求产物相对派发前发生变化。
     */
    adopt_existing_outputs?: boolean
  }
  status?: LegacyTaskStatus
  retry_count?: number
  review_invalid_count?: number
  dispatch_recovery_count?: number
  clarification?: string
  blocked_reason?: string
  active_dispatch?: LegacyDispatchRecord
  dispatch_seq?: number
}

export interface TaskGraph {
  version?: number
  /** Current approved scope, replacing an execution's original request summary. */
  description?: string
  tasks: TaskGraphTask[]
  phases?: Array<{
    id: number
    name: string
    /** Only explicit user-requested checkpoints; independent of advisory milestone review. */
    require_approval?: boolean
    milestone_review?: boolean
    milestone_review_count?: number
    milestone_satisfied?: boolean
    active_dispatch?: LegacyDispatchRecord
  }>
  architect_dispatch_total?: number
  /** 超出软成本阈值时由 Architect 说明为何不能进一步合并；仅告警，不拒绝发布。 */
  cost_justification?: string
}

export function estimateTaskGraphCost(graph: TaskGraph) {
  const byID = new Map(graph.tasks.map((task) => [task.id, task]))
  // Only diagnose additional phase ordering; a missing dependency may be a
  // planning defect, so this must never remove the scheduler's safety barrier.
  const phaseWaits = graph.tasks.flatMap((task) => {
    if (task.phase === undefined) return []
    const ancestors = new Set<string>()
    const pending = new Set([task.id])
    for (const id of pending) {
      for (const dependency of byID.get(id)?.dependencies ?? []) {
        const parent = typeof dependency === "string" ? dependency : dependency.task_id
        ancestors.add(parent)
        pending.add(parent)
      }
    }
    const waiting = graph.tasks
      .filter((other) => other.phase !== undefined && other.phase < task.phase! && !ancestors.has(other.id))
      .map((other) => other.id)
    return waiting.length ? [{ task_id: task.id, waits_for: waiting }] : []
  })
  const reviewTiers = {
    gates_only: graph.tasks.filter((task) => task.review_mode === "gates_only").length,
    light: graph.tasks.filter((task) => !task.review_mode || task.review_mode === "light").length,
    full: graph.tasks.filter((task) => task.review_mode === "full").length,
  }
  const expectedReviewers = graph.tasks.filter((task) => task.review_mode !== "gates_only").length
  const phaseCounts = graph.tasks.reduce<Record<string, number>>((counts, task) => {
    const phase = String(task.phase ?? 0)
    counts[phase] = (counts[phase] ?? 0) + 1
    return counts
  }, {})
  const tasks = graph.tasks.length
  const expectedWorkers = tasks
  const projectedDispatches = expectedWorkers + expectedReviewers
  const maxPhaseTasks = Math.max(0, ...Object.values(phaseCounts))
  const warnings = [
    ...(tasks > 12 ? [`任务数 ${tasks} 超过建议值 12`] : []),
    ...(projectedDispatches > 24 ? [`预计初始派发 ${projectedDispatches} 次超过建议值 24`] : []),
    ...(maxPhaseTasks > 8 ? [`单阶段最多 ${maxPhaseTasks} 个任务超过建议值 8`] : []),
    ...(phaseWaits.length > 0
      ? [
          `${phaseWaits.length} 个任务存在未由依赖边表达的跨阶段等待；确认是否必要，独立任务可在同阶段按依赖调度，禁止删除真实依赖来提速`,
        ]
      : []),
  ]
  return {
    tasks,
    expected_workers: expectedWorkers,
    expected_reviewers: expectedReviewers,
    projected_dispatches: projectedDispatches,
    max_phase_tasks: maxPhaseTasks,
    review_tiers: reviewTiers,
    phase_only_waits: phaseWaits,
    warnings,
    justified: typeof graph.cost_justification === "string" && graph.cost_justification.trim().length > 0,
  }
}

export type TaskBlockCode =
  | "needs_input"
  | "infrastructure"
  | "production_failed"
  | "missing_output"
  | "unchanged_output"
  | "missing_evidence"
  | "review_failed"
  | "dependency_cancelled"
  | "invalid_spec"

export type TaskState =
  | { kind: "waiting" }
  | { kind: "worker_issued"; key: string; issued_at: number }
  | { kind: "worker_claimed"; key: string; issued_at: number; job_id: string; claimed_at: number }
  | {
      kind: "worker_running"
      key: string
      issued_at: number
      job_id: string
      claimed_at: number
      started_at: number
    }
  | { kind: "review_ready" }
  | { kind: "reviewer_issued"; key: string; issued_at: number }
  | { kind: "reviewer_claimed"; key: string; issued_at: number; job_id: string; claimed_at: number }
  | {
      kind: "reviewer_running"
      key: string
      issued_at: number
      job_id: string
      claimed_at: number
      started_at: number
    }
  | { kind: "completed"; completed_at: number }
  | { kind: "blocked"; reason: string; code?: TaskBlockCode; spec_hash?: string }
  | { kind: "cancelled"; reason: string; cancelled_at: number }

export interface TaskRuntime {
  state: TaskState
  revision: number
  dispatch_seq: number
  retry_count: number
  review_failure_count: number
  review_invalid_count: number
  dispatch_recovery_count: number
  artifact_revision?: string
  artifact_committed_at?: number
  artifact_job_id?: string
  /** 生产该 attempt 时 worker 看到的静态规格指纹（审计：规格变更后复审时与当前规格对比） */
  artifact_spec_hash?: string
  /** 生产该 attempt 时的任务图 revision */
  artifact_graph_revision?: number
  clarification?: string
  /**
   * 跨轮失败履历（最近 5 条）：每次返工记录"死于什么"。注入返工提示词，
   * 让新 worker 带上文转向（换方法/报 blocked），而不是失忆重撞同一堵墙
   * （真实事故：下载超时 → 每轮返工都原样重跑下载 → 烧光预算毫无进展）。
   */
  failure_history?: Array<{
    at: number
    kind: string
    detail: string
    report?: { path: string; sha256: string; spec_hash: string; dispatch_key: string; job_id: string }
  }>
  /**
   * 派发 worker 前抓的产物基线（路径 → 内容哈希）。完成闸门据此判断本轮是否真的
   * 产出了东西——只查"文件存在"分不清"真产出"和"文件本来就在、一个字没动"。
   */
  output_baseline?: Record<string, string>
  artifact_baseline?: Record<string, string>
  /** Scheduler acceptance is distinct from a child process completing or claiming PASS. */
  job_results?: Record<string, { accepted: boolean; reason?: string }>
  /**
   * 审查分级的不可逆升格标志：任务发生过任何质量类失败（门禁返工/审查 FAIL/生产 job 失败）
   * 即置位，之后无论图里声明什么 review_mode 一律按 full 审查。出过问题的任务不再享受轻审——
   * 安全边际靠状态机记账，不靠人记得改图。置位点集中在 recordTaskFailure（致命错误除外）。
   */
  review_escalated?: boolean
  /** capsule 轻审查证据不足后，同一产物只允许无损升级一次 full 审查。 */
  review_context_escalated?: boolean
  /** 前序 worker 写到任务 workdir 之外且仍需清理的项目路径；不参与状态迁移。 */
  unexpected_write_paths?: string[]
}

export type PhaseState =
  | { kind: "waiting" }
  | { kind: "architect_issued"; key: string; issued_at: number }
  | { kind: "architect_claimed"; key: string; issued_at: number; job_id: string; claimed_at: number }
  | {
      kind: "architect_running"
      key: string
      issued_at: number
      job_id: string
      claimed_at: number
      started_at: number
    }
  | { kind: "satisfied"; completed_at: number }
  /**
   * 保留态（当前无生产路径写入）：里程碑审查已降为顾问，FAIL 只上报不置 failed；
   * 阶段屏障也只看任务终态、不看阶段状态，本态**不再阻塞任何调度**。
   * 留着它是给"用户显式要求停某阶段"的未来场景当状态机原语（见 task.test.ts 对其语义的锁定：
   * 稳定态、不被例行清理抹掉、只能经 resetFailedPhase 复位）。
   */
  | { kind: "failed"; report: string; failed_at: number }

export interface PhaseRuntime {
  state: PhaseState
  revision: number
  review_count: number
  /** Advisory completion alone is not evidence of a passing milestone review. */
  review_verdict?: "PASS" | "FAIL" | "UNKNOWN"
  review_report?: { path: string; sha256: string; source: "file" | "reply" }
  approval?: { fingerprint: string; requested_at: number; approved_at?: number }
}

export interface TaskRuntimeFile {
  version: 1
  revision: number
  graph_revision: number
  graph_hash?: string
  tasks: Record<string, TaskRuntime>
  phases: Record<string, PhaseRuntime>
  architect_dispatch_total: number
}

/** Approval follows the reviewed phase's contract and accepted artifacts, not unrelated graph edits. */
export function phaseApprovalFingerprint(graph: TaskGraph, runtime: TaskRuntimeFile, phaseID: number) {
  return createHash("sha256").update(canonicalJson({
    phase: graph.phases?.find((phase) => phase.id === phaseID),
    tasks: graph.tasks.filter((task) => task.phase === phaseID).map((task) => ({
      id: task.id, spec: taskSpecHash(task),
      state: runtime.tasks[task.id]?.state,
      artifact: runtime.tasks[task.id]?.artifact_committed_at,
    })),
  })).digest("hex")
}

export function approveCoordinatorPhase(execution: CoordinatorExecution, phaseID: number, graphRevision: number): CoordinatorTaskControlResult {
  const result = withDatabase(execution.project_directory, (database) => transaction(database, (): CoordinatorTaskControlResult => {
    const control = readControlRow(database, execution.id)
    if (!control || !["active", "paused"].includes(control.status)) return taskControlFailure("当前执行状态不接受阶段确认")
    const snapshot = database.statement("SELECT revision, data FROM coordinator_task_graph WHERE execution_id = ?")
      .get<{ revision: number; data: string }>(execution.id)
    if (!snapshot || snapshot.revision !== graphRevision) return taskControlFailure("蓝图已变更，请按当前修订查看阶段成果后再确认")
    const graph = JSON.parse(snapshot.data) as TaskGraph
    const phase = graph.phases?.find((phase) => phase.id === phaseID)
    const runtime = readRuntimeFile(database, execution)
    const approval = runtime?.phases[String(phaseID)]?.approval
    const tasks = graph.tasks.filter((task) => task.phase === phaseID)
    if (!phase?.require_approval || !runtime || !approval || !tasks.length ||
      tasks.some((task) => !["completed", "cancelled"].includes(runtime.tasks[task.id]?.state.kind ?? "")) ||
      approval.fingerprint !== phaseApprovalFingerprint(graph, runtime, phaseID)) {
      return taskControlFailure("阶段尚未等待确认，或成果已变化；不能提前批准后续执行")
    }
    if (approval.approved_at !== undefined) return { ok: true, state: "waiting", killed: 0 }
    approval.approved_at = Date.now()
    writeRuntime(database, execution, runtime)
    persistMutation(database, execution, { events: [{ type: "control", action: "approve_phase", phase_id: phaseID, graph_revision: graphRevision }] })
    persistWake(database, execution.project_directory, execution.id, "control_approve_phase", Date.now())
    return { ok: true, state: "waiting", killed: 0 }
  }))
  if (result.ok) signalCoordinatorProject(execution.project_directory)
  return result
}

export type DispatchView = {
  key: string
  role: DispatchRole
  state: "issued" | "claimed" | "started"
  issued_at: number
  job_id?: string
  claimed_at?: number
  started_at?: number
}

export type ClaimDispatchResult =
  | {
      ok: true
      execution_id: string
      execution_directory: string
      task_id: string
      role: DispatchRole
      dispatch_key: string
      workdir: string
      spec_hash?: string
      artifact_revision?: string
    }
  | { ok: false; reason: string }

export type CoordinatorExecutionStatus = "active" | "pausing" | "paused" | "cancelling" | "cancelled" | "completed"

/** Statuses that still hold the session's goal: mode="new" without allow_parallel must refuse while one exists. */
export const COORDINATOR_UNFINISHED_STATUSES: readonly CoordinatorExecutionStatus[] = [
  "active",
  "pausing",
  "paused",
  "cancelling",
]

export interface CoordinatorExecution {
  id: string
  project_directory: string
  directory: string
  root_session_id: string
  label?: string
  description?: string
  created_at: number
  status: CoordinatorExecutionStatus
  legacy: boolean
  graph_revision: number
  last_resumed_revision: number
  graph_hash?: string
  control_epoch: number
  max_concurrency: number
  review_protocol: "text" | "structured"
  context_protocol: "legacy" | "capsule_v1"
}

export interface CoordinatorReviewDecision {
  reviewer_job_id: string
  execution_id: string
  task_id: string
  dispatch_key: string
  artifact_revision: string
  verdict: "pass" | "fail" | "invalid_spec" | "insufficient_context"
  reasons: string[]
  produced_graph_revision?: number
  produced_spec_hash?: string
  submitted_at: number
}

export interface CoordinatorTaskGraphSnapshot {
  revision: number
  graph_hash: string
  graph: TaskGraph
  published_at: number
}

export interface CoordinatorLease {
  owner_id: string
  epoch: number
}

export type CoordinatorJobStatus =
  | "claimed"
  | "running"
  | "completed"
  | "error"
  | "cancelled"
  | "orphaned"
  | "superseded"

export interface CoordinatorJob {
  id: string
  execution_id: string
  dispatch_key: string
  task_id: string
  role: DispatchRole
  artifact_revision?: string
  provider_id?: string
  owner_process_id: string
  owner_epoch: number
  status: CoordinatorJobStatus
  created_at: number
  started_at?: number
  heartbeat_at: number
  lease_expires_at: number
  finished_at?: number
  cancel_requested_at?: number
  output?: string
  error?: string
}

export interface CoordinatorJobUsage {
  job_id: string
  execution_id: string
  model_turns: number
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  tokens_cache_read: number
  tokens_cache_write: number
  cost: number
  tool_calls: number
  read_calls: number
  read_bytes: number
  tool_usage: Record<string, number>
  context_profile: unknown[]
  recorded_at: number
}

export interface CoordinatorInspectionCache {
  cache_key: string
  execution_id: string
  task_id: string
  spec_hash: string
  artifact_hash: string
  verification_hash: string
  policy_version: string
  verdict: "pass"
  reasons: string[]
  report: string
  created_at: number
}

export interface CoordinatorEventInput {
  type: string
  [key: string]: unknown
}

export type CoordinatorOutboxInput =
  | { kind: "cancel_job"; job_id: string }
  | { kind: "sync_manifest" }
  | {
      kind: "publish_file"
      source: string
      target: string
      expected_sha256: string
      task_id?: string
      artifact_revision?: string
      /** Only the immutable attempt-manifest publication may commit the attempt identity in SQLite. */
      commit_artifact?: true
    }
  | {
      kind: "cleanup_scratch"
      task_id: string
      artifact_revision: string
      path: string
    }
  | {
      kind: "notify_main"
      notification_id: string
      message_id: string
      session_id: string
      status: "running" | "completed" | "blocked" | "failed" | "paused" | "cancelled" | "warning"
      summary?: string
      text: string
      interaction?: import("./coordinator-main-notifier").WorkflowInteraction
      recordOnly?: boolean
    }

export interface CoordinatorOutboxRecord {
  id: string
  execution_id: string
  kind: CoordinatorOutboxInput["kind"]
  payload: CoordinatorOutboxInput
  created_at: number
  attempts: number
}

export interface CoordinatorDeadLetter extends CoordinatorOutboxRecord {
  dead_lettered_at: number
  last_error?: string
  resolved_at?: number
  resolution?: string
}

export interface CoordinatorWake {
  project_directory: string
  execution_id: string
  reason: string
  revision: number
}

export interface CoordinatorRuntimeMutation {
  events?: CoordinatorEventInput[]
  outbox?: CoordinatorOutboxInput[]
  execution_status?: CoordinatorExecution["status"]
  dispatch_actions?: CoordinatorDispatchAction[]
}

export interface CoordinatorDispatchAction {
  action: string
  task_id: string
  dispatch_key: string
  subagent_type: string
  prompt: string
  description: string
  workdir: string
  spec_hash?: string
  waiting_capacity?: boolean
}

export interface CoordinatorSessionScope {
  session_id: string
  execution_id: string
  role: string
  task_id?: string
  dispatch_key?: string
  workdir: string
  spec_hash?: string
  artifact_revision?: string
}

const locks = KeyedMutex.makeUnsafe<string>()
const coordinatorProcessID = `${process.pid}-${ulid().toLowerCase()}`
const JOB_LEASE_MS = 120_000
/** A claimed dispatch may still be registering its job; expiry only schedules fenced reconciliation. */
export const DISPATCH_GRACE_MS = 300_000

export function coordinatorLeaseOwner(sessionID: string) {
  return `${sessionID}@${coordinatorProcessID}`
}

export function coordinatorReactorLeaseOwner(executionID: string) {
  return coordinatorLeaseOwner(`reactor:${executionID}`)
}

export class CoordinatorLeaseConflictError extends Error {
  constructor(
    readonly executionID: string,
    readonly ownerID: string,
    readonly expiresAt: number,
  ) {
    super(
      `Coordinator execution ${executionID} is owned by another scheduler until ${new Date(expiresAt).toISOString()}`,
    )
    this.name = "CoordinatorLeaseConflictError"
  }
}

export const withCoordinatorProcessLock = (execution: CoordinatorExecution) => locks.withLock(execution.id)

export const withCoordinatorLock =
  (execution: CoordinatorExecution, ownerID: string, ttl = 120_000) =>
  <A, E, R>(effect: (lease: CoordinatorLease) => Effect.Effect<A, E, R>) =>
    locks.withLock(execution.id)(
      Effect.sync(() => acquireCoordinatorLease(execution, ownerID, ttl)).pipe(Effect.flatMap(effect)),
    )

export const withCoordinatorLease =
  (execution: CoordinatorExecution, ownerID: string, ttl = 120_000) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.sync(() => acquireCoordinatorLease(execution, ownerID, ttl)).pipe(Effect.andThen(effect))

export function createCoordinatorExecution(input: {
  project_directory: string
  session_id: string
  mode: "ensure" | "new"
  label?: string
  description?: string
  allow_parallel?: boolean
  /** true = 创建即 paused（硬确认门闸）：蓝图发布不会自动执行，用户确认后 resume 才启动调度。工具入口一律为 true。 */
  start_paused?: boolean
  /** Low-level compatibility default is text; production creation paths explicitly select structured. */
  review_protocol?: CoordinatorExecution["review_protocol"]
  context_protocol?: CoordinatorExecution["context_protocol"]
  max_concurrency?: number
}): CoordinatorExecution {
  const projectDir = path.resolve(input.project_directory)
  const execution = withDatabase(projectDir, (database) =>
    transaction(database, () => {
      const current = executionForSession(database, projectDir, input.session_id)
      if (current && input.mode === "ensure") return current
      // paused/pausing/cancelling 都算未结束：目标仍挂在该执行上，开新执行必须显式并行
      if (
        current &&
        input.mode === "new" &&
        COORDINATOR_UNFINISHED_STATUSES.includes(current.status) &&
        !input.allow_parallel
      ) {
        throw new Error(
          `Session ${input.session_id} already has unfinished execution ${current.id} (${current.status}); pass allow_parallel=true only for an intentional parallel goal`,
        )
      }
      const created: CoordinatorExecution = {
        id: `exe_${ulid().toLowerCase()}`,
        project_directory: projectDir,
        directory: "",
        root_session_id: input.session_id,
        ...(input.label?.trim() ? { label: input.label.trim().slice(0, 160) } : {}),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        created_at: Date.now(),
        status: input.start_paused ? "paused" : "active",
        legacy: false,
        graph_revision: 0,
        last_resumed_revision: 0,
        control_epoch: 1,
        max_concurrency: clampMaxConcurrency(input.max_concurrency),
        review_protocol: input.review_protocol ?? "text",
        context_protocol: input.context_protocol ?? "legacy",
      }
      created.directory = executionDirectory(projectDir, created.id)
      database
        .statement(
          "INSERT INTO coordinator_execution " +
            "(id, root_session_id, label, description, created_at, status, legacy, review_protocol, context_protocol, max_concurrency) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          created.id,
          created.root_session_id,
          created.label ?? null,
          created.description ?? null,
          created.created_at,
          created.status,
          0,
          created.review_protocol,
          created.context_protocol,
          created.max_concurrency,
        )
      activateSessionExecution(database, input.session_id, created.id, Date.now())
      return created
    }),
  )
  ensureExecutionDirectory(execution)
  enqueueCoordinatorWake(execution, "execution_created")
  return execution
}

export function importLegacyCoordinatorExecution(input: {
  project_directory: string
  session_id: string
  label?: string
  description?: string
  allow_parallel?: boolean
  start_paused?: boolean
  max_concurrency?: number
}): CoordinatorExecution {
  const projectDir = path.resolve(input.project_directory)
  const source = path.join(projectDir, ".stodex", "shared")
  const sourceGraph = path.join(source, "plan", "task-graph.json")
  const graph = readLegacyTaskGraph(sourceGraph)
  // 遗留图产生于 outputs 契约之前：迁移时补空声明，不用新规则卡死老数据（这些任务多半已完成）
  for (const task of graph.tasks ?? []) if (task.outputs === undefined) task.outputs = []
  const errors = validateTaskGraph(graph, projectDir)
  if (errors.length > 0) throw new Error(`Legacy task graph is invalid: ${errors.join("; ")}`)

  const sourcePath = process.platform === "win32" ? source.toLowerCase() : source
  const fingerprint = legacyFingerprint(source)
  const existing = withDatabase(projectDir, (database) =>
    database
      .statement("SELECT execution_id FROM coordinator_legacy_import WHERE source_path = ?")
      .get<{ execution_id: string }>(sourcePath),
  )
  if (existing) throw new Error(`Legacy source was already imported into ${existing.execution_id}`)

  const created: CoordinatorExecution = {
    id: `exe_${ulid().toLowerCase()}`,
    project_directory: projectDir,
    directory: "",
    root_session_id: input.session_id,
    ...(input.label?.trim() ? { label: input.label.trim().slice(0, 160) } : {}),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    created_at: Date.now(),
    status: input.start_paused ? "paused" : "active",
    legacy: true,
    graph_revision: 0,
    last_resumed_revision: 0,
    control_epoch: 1,
    max_concurrency: clampMaxConcurrency(input.max_concurrency),
    review_protocol: "text",
    context_protocol: "legacy",
  }
  created.directory = executionDirectory(projectDir, created.id)
  const staging = `${created.directory}.import-${ulid().toLowerCase()}.tmp`

  try {
    fs.mkdirSync(path.join(staging, "plan"), { recursive: true })
    fs.mkdirSync(path.join(staging, "artifacts"), { recursive: true })
    fs.mkdirSync(path.join(staging, "log"), { recursive: true })
    fs.cpSync(path.join(source, "plan"), path.join(staging, "plan"), { recursive: true, force: false })
    const sourceArtifacts = path.join(source, "artifacts")
    if (fs.existsSync(sourceArtifacts)) {
      fs.cpSync(sourceArtifacts, path.join(staging, "artifacts"), { recursive: true, force: false })
    }
    if (legacyFingerprint(staging) !== fingerprint) {
      throw new Error("Legacy source changed while it was being imported")
    }
    // plan 是原样复制进来的，落盘的图仍缺 outputs；把补全后的图写回，否则导入的执行实例读图会失败
    writeJson(path.join(staging, "plan", "task-graph.json"), graph)
    writeJson(path.join(staging, "manifest.json"), {
      schema_version: 4,
      execution_id: created.id,
      root_session_id: created.root_session_id,
      label: created.label,
      description: created.description,
      created_at: new Date(created.created_at).toISOString(),
      status: created.status,
      review_protocol: created.review_protocol,
      context_protocol: created.context_protocol,
      max_concurrency: created.max_concurrency,
      legacy_import: {
        source: path.relative(projectDir, source).replaceAll("\\", "/"),
        imported_at: new Date().toISOString(),
        fingerprint,
      },
    })
    fs.renameSync(staging, created.directory)

    try {
      withDatabase(projectDir, (database) =>
        transaction(database, () => {
          const current = executionForSession(database, projectDir, input.session_id)
          if (current && COORDINATOR_UNFINISHED_STATUSES.includes(current.status) && !input.allow_parallel) {
            throw new Error(
              `Session ${input.session_id} already has unfinished execution ${current.id} (${current.status}); pass allow_parallel=true only for an intentional parallel import`,
            )
          }
          database
            .statement(
              "INSERT INTO coordinator_execution " +
                "(id, root_session_id, label, description, created_at, status, legacy, review_protocol, context_protocol, max_concurrency) " +
                "VALUES (?, ?, ?, ?, ?, ?, 1, 'text', 'legacy', ?)",
            )
            .run(
              created.id,
              created.root_session_id,
              created.label ?? null,
              created.description ?? null,
              created.created_at,
              created.status,
              created.max_concurrency,
            )
          database
            .statement(
              "INSERT INTO coordinator_legacy_import " +
                "(source_path, execution_id, imported_at, source_fingerprint) VALUES (?, ?, ?, ?)",
            )
            .run(sourcePath, created.id, Date.now(), fingerprint)
          // Import is an explicit compatibility boundary. Commit its validated
          // graph here rather than silently publishing a file during a later read.
          const data = canonicalJson(graph)
          const graphHash = createHash("sha256").update(data).digest("hex")
          database
            .statement(
              "INSERT INTO coordinator_task_graph (execution_id, revision, graph_hash, data, published_at) VALUES (?, 1, ?, ?, ?)",
            )
            .run(created.id, graphHash, data, created.created_at)
          database
            .statement("UPDATE coordinator_execution SET graph_revision = 1, graph_hash = ? WHERE id = ?")
            .run(graphHash, created.id)
          created.graph_revision = 1
          created.graph_hash = graphHash
          activateSessionExecution(database, input.session_id, created.id, Date.now())
        }),
      )
    } catch (cause) {
      fs.rmSync(created.directory, { recursive: true, force: true })
      throw cause
    }
    enqueueCoordinatorWake(created, "legacy_imported")
    return created
  } catch (cause) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw cause
  }
}

export function listCoordinatorExecutions(projectDir: string, sessionID?: string): CoordinatorExecution[] {
  const project = path.resolve(projectDir)
  return withDatabase(project, (database) => {
    const rows = sessionID
      ? database
          .statement(
            "SELECT DISTINCT e.id, e.root_session_id, e.label, e.description, e.created_at, e.status, e.legacy, " +
              "e.graph_revision, e.last_resumed_revision, e.graph_hash, e.control_epoch, e.max_concurrency, e.review_protocol, e.context_protocol " +
              "FROM coordinator_execution e JOIN coordinator_session_execution_history h ON h.execution_id = e.id " +
              "WHERE h.session_id = ? ORDER BY e.created_at DESC",
          )
          .all<ExecutionRow>(sessionID)
      : database
          .statement(
            "SELECT id, root_session_id, label, description, created_at, status, legacy, graph_revision, last_resumed_revision, graph_hash, control_epoch, " +
              "max_concurrency, review_protocol, context_protocol " +
              "FROM coordinator_execution ORDER BY created_at DESC",
          )
          .all<ExecutionRow>()
    return rows.map((row) => executionFromRow(project, row))
  })
}

export function useCoordinatorExecution(projectDir: string, sessionID: string, executionID: string) {
  return selectCoordinatorExecution(projectDir, sessionID, executionID, true)
}

export function attachCoordinatorExecution(projectDir: string, sessionID: string, executionID: string) {
  return selectCoordinatorExecution(projectDir, sessionID, executionID, false)
}

function selectCoordinatorExecution(
  projectDir: string,
  sessionID: string,
  executionID: string,
  requireHistory: boolean,
) {
  const project = path.resolve(projectDir)
  const execution = withDatabase(project, (database) =>
    transaction(database, () => {
      const selected = executionByID(database, project, executionID)
      if (!selected) throw new Error(`Coordinator execution ${executionID} does not exist`)
      const known = database
        .statement(
          "SELECT 1 AS found FROM coordinator_session_execution_history WHERE session_id = ? AND execution_id = ?",
        )
        .get<{ found: number }>(sessionID, executionID)
      if (requireHistory && !known && selected.root_session_id !== sessionID) {
        throw new Error(`Session ${sessionID} has no history for coordinator execution ${executionID}`)
      }
      activateSessionExecution(database, sessionID, executionID, Date.now())
      return selected
    }),
  )
  ensureExecutionDirectory(execution)
  return execution
}

export interface CoordinatorControlResult {
  ok: boolean
  status: CoordinatorExecutionStatus
  control_epoch: number
  revoked_dispatches: number
  inflight_jobs: number
  resumed_revision?: number
  reason?: string
}

function readControlRow(database: CoordinatorDatabase, executionID: string) {
  return database
    .statement(
      "SELECT status, control_epoch, graph_revision, last_resumed_revision, max_concurrency FROM coordinator_execution WHERE id = ?",
    )
    .get<{
      status: CoordinatorExecutionStatus
      control_epoch: number
      graph_revision: number
      last_resumed_revision: number
      max_concurrency: number
    }>(executionID)
}

function controlFailure(
  execution: CoordinatorExecution,
  reason: string,
  current?: { status: CoordinatorExecutionStatus; control_epoch: number },
): CoordinatorControlResult {
  return {
    ok: false,
    status: current?.status ?? execution.status,
    control_epoch: current?.control_epoch ?? execution.control_epoch,
    revoked_dispatches: 0,
    inflight_jobs: 0,
    reason,
  }
}

/** In-flight = a live job or a dispatch someone already claimed; issued-only dispatches are revocable, not in-flight. */
function countCoordinatorInflight(database: CoordinatorDatabase, executionID: string) {
  const jobs =
    database
      .statement(
        "SELECT COUNT(*) AS n FROM coordinator_job WHERE execution_id = ? AND status IN ('claimed', 'running')",
      )
      .get<{ n: number }>(executionID)?.n ?? 0
  const dispatches =
    database
      .statement(
        "SELECT COUNT(*) AS n FROM coordinator_dispatch WHERE execution_id = ? AND state IN ('claimed', 'started')",
      )
      .get<{ n: number }>(executionID)?.n ?? 0
  return { jobs, dispatches, total: jobs + dispatches }
}

/**
 * Revoke runtime dispatch views so persistRuntimeRows supersedes their table rows in the same transaction.
 * scope "issued" keeps claimed/running work alive (pause: let workers finish); scope "all" tears everything down.
 */
function revokeCoordinatorDispatches(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  scope: "issued" | "all",
): number {
  const runtime = readRuntimeFile(database, execution)
  let revoked = 0
  if (runtime) {
    Object.values(runtime.tasks).forEach((task) => {
      const kind = task.state.kind
      const covered =
        scope === "all"
          ? kind.startsWith("worker_") || kind.startsWith("reviewer_")
          : kind === "worker_issued" || kind === "reviewer_issued"
      if (!covered) return
      setTaskState(task, kind.startsWith("worker_") ? { kind: "waiting" } : { kind: "review_ready" })
      revoked++
    })
    Object.values(runtime.phases).forEach((phase) => {
      const kind = phase.state.kind
      const covered = scope === "all" ? kind.startsWith("architect_") : kind === "architect_issued"
      if (!covered) return
      setPhaseState(phase, { kind: "waiting" })
      revoked++
    })
    if (revoked > 0) writeRuntime(database, execution, runtime)
  }
  return revoked
}

export function pauseCoordinatorExecution(execution: CoordinatorExecution): CoordinatorControlResult {
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorControlResult => {
      const current = readControlRow(database, execution.id)
      if (!current) return controlFailure(execution, "执行实例不存在")
      if (current.status === "paused") {
        return {
          ok: true,
          status: "paused",
          control_epoch: current.control_epoch,
          revoked_dispatches: 0,
          inflight_jobs: 0,
        }
      }
      if (current.status !== "active" && current.status !== "pausing") {
        return controlFailure(execution, `状态 ${current.status} 的执行不能暂停`, current)
      }
      let epoch = current.control_epoch
      if (current.status === "active") {
        const updated = database
          .statement(
            "UPDATE coordinator_execution SET status = 'pausing', control_epoch = control_epoch + 1 " +
              "WHERE id = ? AND status = 'active'",
          )
          .run(execution.id)
        if (updated.changes === 0) return controlFailure(execution, "暂停失败：执行状态被并发修改", current)
        epoch += 1
      }
      // 暂停即时生效（与主流 agent 的中断语义一致）：LLM 会话无法冻结续跑，
      // 在途未提交的工作立即作废（不计返工），已提交产物保留；resume 后由对账重派
      const revoked = revokeCoordinatorDispatches(database, execution, "all")
      const orphaned = database
        .statement(
          "UPDATE coordinator_dispatch SET state = 'superseded' WHERE execution_id = ? AND state IN ('issued', 'claimed', 'started')",
        )
        .run(execution.id).changes
      const jobs = database
        .statement("SELECT id FROM coordinator_job WHERE execution_id = ? AND status IN ('claimed', 'running')")
        .all<{ id: string }>(execution.id)
      const inflight = countCoordinatorInflight(database, execution.id)
      let status: CoordinatorExecutionStatus = "pausing"
      if (inflight.total === 0) {
        database
          .statement("UPDATE coordinator_execution SET status = 'paused' WHERE id = ? AND status = 'pausing'")
          .run(execution.id)
        status = "paused"
      }
      persistMutation(database, execution, {
        events: [{ type: "control", action: "pause", status, control_epoch: epoch }],
        outbox: [{ kind: "sync_manifest" }, ...jobs.map((job) => ({ kind: "cancel_job" as const, job_id: job.id }))],
      })
      persistWake(database, execution.project_directory, execution.id, "control_pause", Date.now())
      return {
        ok: true,
        status,
        control_epoch: epoch,
        revoked_dispatches: revoked + orphaned,
        inflight_jobs: inflight.jobs,
      }
    }),
  )
  if (result.ok) {
    execution.status = result.status
    execution.control_epoch = result.control_epoch
  }
  signalCoordinatorProject(execution.project_directory)
  return result
}

export function resumeCoordinatorExecution(
  execution: CoordinatorExecution,
  options: { allow_unchanged?: boolean; reason?: string; notify_main_started?: boolean } = {},
): CoordinatorControlResult {
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorControlResult => {
      const current = readControlRow(database, execution.id)
      if (!current) return controlFailure(execution, "执行实例不存在")
      if (current.status === "active") {
        return {
          ok: true,
          status: "active",
          control_epoch: current.control_epoch,
          revoked_dispatches: 0,
          inflight_jobs: 0,
        }
      }
      if (current.status === "pausing") {
        return controlFailure(
          execution,
          "执行仍在停止旧 job，不能恢复；等待进入 paused，或 cancel_execution 终止",
          current,
        )
      }
      if (current.status !== "paused") {
        return controlFailure(execution, `状态 ${current.status} 的执行不能恢复`, current)
      }
      const reason = options.reason?.trim()
      if (current.graph_revision <= current.last_resumed_revision && !options.allow_unchanged) {
        return controlFailure(
          execution,
          `未发布新的任务图：当前 revision ${current.graph_revision}，上次恢复使用的也是 revision ${current.last_resumed_revision}。` +
            "请先让 architect 用 coordinator_graph 发布需求变更，再 resume；确需按原图继续时显式传 allow_unchanged=true 并填写 reason。",
          current,
        )
      }
      if (current.graph_revision <= current.last_resumed_revision && !reason) {
        return controlFailure(
          execution,
          "allow_unchanged=true 时必须填写非空 reason，说明为何确认按原任务图继续",
          current,
        )
      }
      const updated = database
        .statement(
          "UPDATE coordinator_execution SET status = 'active', control_epoch = control_epoch + 1, " +
            "last_resumed_revision = graph_revision " +
            "WHERE id = ? AND status = 'paused' AND graph_revision = ? AND last_resumed_revision = ?",
        )
        .run(execution.id, current.graph_revision, current.last_resumed_revision)
      if (updated.changes === 0) return controlFailure(execution, "恢复失败：执行状态被并发修改", current)
      const epoch = current.control_epoch + 1
      persistMutation(database, execution, {
        events: [
          {
            type: "control",
            action: "resume",
            status: "active",
            control_epoch: epoch,
            graph_revision: current.graph_revision,
            ...(reason ? { reason: reason.slice(0, 500) } : {}),
          },
        ],
        outbox: [
          { kind: "sync_manifest" },
          ...(options.notify_main_started && current.last_resumed_revision === 0
            ? [
                {
                  kind: "notify_main" as const,
                  notification_id: `${execution.id}:planning:started`,
                  message_id: MessageID.ascending(),
                  session_id: execution.root_session_id,
                  status: "running" as const,
                  text: [
                    `<coordinator-event execution="${execution.id}" status="running">`,
                    `Static Workflow 已在后台启动，执行实例 ${execution.id}。`,
                    "</coordinator-event>",
                  ].join("\n"),
                },
              ]
            : []),
        ],
      })
      persistWake(database, execution.project_directory, execution.id, "control_resume", Date.now())
      return {
        ok: true,
        status: "active",
        control_epoch: epoch,
        revoked_dispatches: 0,
        inflight_jobs: 0,
        resumed_revision: current.graph_revision,
      }
    }),
  )
  if (result.ok) {
    execution.status = result.status
    execution.control_epoch = result.control_epoch
    if (result.resumed_revision !== undefined) execution.last_resumed_revision = result.resumed_revision
  }
  signalCoordinatorProject(execution.project_directory)
  return result
}

export function cancelCoordinatorExecution(execution: CoordinatorExecution, reason?: string): CoordinatorControlResult {
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorControlResult => {
      const current = readControlRow(database, execution.id)
      if (!current) return controlFailure(execution, "执行实例不存在")
      if (current.status === "cancelled") {
        return {
          ok: true,
          status: "cancelled",
          control_epoch: current.control_epoch,
          revoked_dispatches: 0,
          inflight_jobs: 0,
        }
      }
      if (current.status === "completed") {
        return controlFailure(execution, "已完成的执行不能取消", current)
      }
      let epoch = current.control_epoch
      if (current.status !== "cancelling") {
        const updated = database
          .statement(
            "UPDATE coordinator_execution SET status = 'cancelling', control_epoch = control_epoch + 1 " +
              "WHERE id = ? AND status IN ('active', 'pausing', 'paused')",
          )
          .run(execution.id)
        if (updated.changes === 0) return controlFailure(execution, "取消失败：执行状态被并发修改", current)
        epoch += 1
      }
      const revoked = revokeCoordinatorDispatches(database, execution, "all")
      const superseded = database
        .statement(
          "UPDATE coordinator_dispatch SET state = 'superseded' " +
            "WHERE execution_id = ? AND state IN ('issued', 'claimed', 'started')",
        )
        .run(execution.id).changes
      const jobs = database
        .statement("SELECT id FROM coordinator_job WHERE execution_id = ? AND status IN ('claimed', 'running')")
        .all<{ id: string }>(execution.id)
      persistMutation(database, execution, {
        events: [{ type: "control", action: "cancel_execution", control_epoch: epoch, ...(reason ? { reason } : {}) }],
        outbox: [{ kind: "sync_manifest" }, ...jobs.map((job) => ({ kind: "cancel_job" as const, job_id: job.id }))],
      })
      let status: CoordinatorExecutionStatus = "cancelling"
      if (jobs.length === 0) {
        database
          .statement("UPDATE coordinator_execution SET status = 'cancelled' WHERE id = ? AND status = 'cancelling'")
          .run(execution.id)
        status = "cancelled"
      }
      persistWake(database, execution.project_directory, execution.id, "control_cancel", Date.now())
      return {
        ok: true,
        status,
        control_epoch: epoch,
        revoked_dispatches: revoked + superseded,
        inflight_jobs: jobs.length,
      }
    }),
  )
  if (result.ok) {
    execution.status = result.status
    execution.control_epoch = result.control_epoch
  }
  signalCoordinatorProject(execution.project_directory)
  return result
}

export interface CoordinatorTaskControlResult {
  ok: boolean
  state?: TaskState["kind"]
  killed: number
  reason?: string
}

function taskControlFailure(reason: string): CoordinatorTaskControlResult {
  return { ok: false, killed: 0, reason }
}

function requestTaskJobCancellations(database: CoordinatorDatabase, executionID: string, taskID: string) {
  return database
    .statement(
      "SELECT id FROM coordinator_job WHERE execution_id = ? AND task_id = ? AND status IN ('claimed', 'running')",
    )
    .all<{ id: string }>(executionID, taskID)
}

function isCurrentTaskJob(
  database: CoordinatorDatabase,
  executionID: string,
  taskID: string,
  task: TaskRuntime,
  jobID: string,
) {
  if (!("job_id" in task.state) || task.state.job_id !== jobID) return false
  return Boolean(
    database
      .statement(
        "SELECT id FROM coordinator_job WHERE execution_id = ? AND task_id = ? AND id = ? AND status IN ('claimed', 'running')",
      )
      .get<{ id: string }>(executionID, taskID, jobID),
  )
}

/** cancel_task：终止单个 DAG 节点（终态，不再自动执行）。completed 不可取消——作废已完成产物走蓝图替代任务。 */
export function cancelCoordinatorTask(
  execution: CoordinatorExecution,
  taskID: string,
  reason?: string,
  expectedJobID?: string,
): CoordinatorTaskControlResult {
  const graph = readTaskGraph(execution)
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorTaskControlResult => {
      const control = readControlRow(database, execution.id)
      if (!control) return taskControlFailure("执行实例不存在")
      if (control.status === "cancelling" || control.status === "cancelled" || control.status === "completed") {
        return taskControlFailure(`执行状态 ${control.status} 下不能单独取消任务`)
      }
      const runtime =
        readRuntimeFile(database, execution) ??
        readLegacyRuntime(execution) ??
        (graph ? migrateRuntime(graph, execution) : null)
      const task = runtime?.tasks[taskID]
      if (!runtime || !task) return taskControlFailure(`任务 ${taskID} 不存在于运行时`)
      // Check inside the mutation transaction so a delayed UI action cannot cancel a replacement Agent.
      if (expectedJobID && !isCurrentTaskJob(database, execution.id, taskID, task, expectedJobID))
        return taskControlFailure("所选 Agent 已结束或已被替换，请刷新后再操作")
      if (task.state.kind === "cancelled") return { ok: true, state: "cancelled", killed: 0 }
      if (task.state.kind === "completed") {
        return taskControlFailure(
          `任务 ${taskID} 已完成，有正式产物与下游依赖，不能直接取消；需作废请让 architect 发布替代任务`,
        )
      }
      const jobs = requestTaskJobCancellations(database, execution.id, taskID)
      setTaskCancelled(task, reason ?? "用户取消该任务")
      writeRuntime(database, execution, runtime)
      persistMutation(database, execution, {
        events: [{ type: "control", action: "cancel_task", task_id: taskID, killed: jobs.length }],
        outbox: jobs.map((job) => ({ kind: "cancel_job" as const, job_id: job.id })),
      })
      persistWake(database, execution.project_directory, execution.id, "control_cancel_task", Date.now())
      return { ok: true, state: "cancelled", killed: jobs.length }
    }),
  )
  signalCoordinatorProject(execution.project_directory)
  return result
}

/** retry_task：终止当前派发并把任务重置回 waiting（计入返工），Reactor 在 active 状态下自动重派。 */
export function retryCoordinatorTask(
  execution: CoordinatorExecution,
  taskID: string,
  clarification?: string,
  expectedJobID?: string,
): CoordinatorTaskControlResult {
  const graph = readTaskGraph(execution)
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorTaskControlResult => {
      const control = readControlRow(database, execution.id)
      if (!control) return taskControlFailure("执行实例不存在")
      if (control.status === "cancelling" || control.status === "cancelled" || control.status === "completed") {
        return taskControlFailure(`执行状态 ${control.status} 下不能重试任务`)
      }
      const runtime =
        readRuntimeFile(database, execution) ??
        readLegacyRuntime(execution) ??
        (graph ? migrateRuntime(graph, execution) : null)
      const task = runtime?.tasks[taskID]
      if (!runtime || !task) return taskControlFailure(`任务 ${taskID} 不存在于运行时`)
      if (expectedJobID && !isCurrentTaskJob(database, execution.id, taskID, task, expectedJobID))
        return taskControlFailure("所选 Agent 已结束或已被替换，请刷新后再操作")
      if (task.state.kind === "completed") return taskControlFailure(`任务 ${taskID} 已完成，绝不重做`)
      if (task.state.kind === "cancelled") {
        return taskControlFailure(`任务 ${taskID} 已取消（终态）；要恢复它请让 architect 发布替代任务`)
      }
      if (task.state.kind === "blocked" && task.state.code === "invalid_spec") {
        return taskControlFailure(
          `任务 ${taskID} 因 invalid_spec 阻塞；retry_task 不能修复错误规格，请让 architect 修订本任务并重新发布任务图`,
        )
      }
      const jobs = requestTaskJobCancellations(database, execution.id, taskID)
      // 产物完好、只差审查对账时禁止重试：cancel 会白扔已完成的交付物
      if (jobs.length === 0 && taskPublicStatus(task) === "pending_review") {
        return taskControlFailure(
          `任务 ${taskID} 处于 pending_review 且没有运行中的 job；产物已提交，等 Reactor 对账重派审查即可，不应重试`,
        )
      }
      const manuallyRecovering = task.state.kind === "blocked"
      if (clarification?.trim()) {
        task.clarification = task.clarification
          ? `${task.clarification}\n${clarification.trim()}`
          : clarification.trim()
      }
      // blocked 表示自动预算已经耗尽。用户显式选择重试时要开启一份新的自动预算，
      // 否则下一次失败会立刻再次 blocked，界面上的“重试”实际上只有一次机会。
      task.retry_count = manuallyRecovering ? 0 : task.retry_count + 1
      if (manuallyRecovering) {
        task.review_failure_count = 0
        task.review_invalid_count = 0
        task.dispatch_recovery_count = 0
      }
      setTaskWaiting(task)
      writeRuntime(database, execution, runtime)
      persistMutation(database, execution, {
        events: [
          {
            type: "control",
            action: "retry_task",
            task_id: taskID,
            killed: jobs.length,
            reset_budget: manuallyRecovering,
          },
        ],
        outbox: jobs.map((job) => ({ kind: "cancel_job" as const, job_id: job.id })),
      })
      persistWake(database, execution.project_directory, execution.id, "control_retry_task", Date.now())
      return { ok: true, state: "waiting", killed: jobs.length }
    }),
  )
  signalCoordinatorProject(execution.project_directory)
  return result
}

/**
 * clarify_task：给任务追加用户澄清（与 coordinator_tick 的 HITL resume 同语义）：
 * needs_input / legacy blocked → 解冻回 waiting 并清零重试预算；其余 blocked 只追加说明，
 * 必须由 retry_task、修订规格或修复基础设施来恢复。不能把“缺产物/缺证据”伪装成用户没说清楚。
 * 其余非终态只追加澄清（下次派发时注入提示词）。这是 Main 收到用户回答后的状态机入口——
 * 用户答复直接进状态机，不经任何代理转述。
 */
export function clarifyCoordinatorTask(
  execution: CoordinatorExecution,
  taskID: string,
  clarification: string,
): CoordinatorTaskControlResult {
  const graph = readTaskGraph(execution)
  const trimmed = clarification.trim()
  if (!trimmed) return taskControlFailure("澄清内容为空")
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): CoordinatorTaskControlResult => {
      const control = readControlRow(database, execution.id)
      if (!control) return taskControlFailure("执行实例不存在")
      if (control.status === "cancelling" || control.status === "cancelled" || control.status === "completed") {
        return taskControlFailure(`执行状态 ${control.status} 下不能提交澄清`)
      }
      const runtime =
        readRuntimeFile(database, execution) ??
        readLegacyRuntime(execution) ??
        (graph ? migrateRuntime(graph, execution) : null)
      const task = runtime?.tasks[taskID]
      if (!runtime || !task) return taskControlFailure(`任务 ${taskID} 不存在于运行时`)
      if (task.state.kind === "completed" || task.state.kind === "cancelled") {
        return taskControlFailure(`任务 ${taskID} 已终态，澄清无处生效`)
      }
      task.clarification = task.clarification ? `${task.clarification}\n${trimmed}` : trimmed
      let state: TaskState["kind"] = task.state.kind
      if (task.state.kind === "blocked") {
        if (task.state.code === undefined || task.state.code === "needs_input") {
          setTaskWaiting(task)
          task.retry_count = 0
          task.review_failure_count = 0
          task.review_invalid_count = 0
          task.dispatch_recovery_count = 0
          state = "waiting"
        }
      }
      writeRuntime(database, execution, runtime)
      persistMutation(database, execution, {
        events: [{ type: "control", action: "clarify_task", task_id: taskID, clarification: trimmed.slice(0, 500) }],
      })
      persistWake(database, execution.project_directory, execution.id, "control_clarify_task", Date.now())
      return { ok: true, state, killed: 0 }
    }),
  )
  signalCoordinatorProject(execution.project_directory)
  return result
}

/**
 * Quiesce 模式下代替签发：把任务落回稳定的待派发状态（不新增派发、不丢已提交产物）。
 * artifact 已提交 → review_ready（欠一次审查）；否则 → waiting。completed/blocked 本身稳定，不动。
 */
export function parkTaskForQuiesce(task: TaskRuntime) {
  const kind = task.state.kind
  if (kind === "waiting" || kind === "review_ready" || kind === "completed" || kind === "blocked") return
  if (kind === "cancelled") return
  setTaskState(task, task.artifact_committed_at !== undefined ? { kind: "review_ready" } : { kind: "waiting" })
}

/**
 * Reactor 的收敛转换：pausing→paused（在途 job 与已领取派发全部清空后）、cancelling→cancelled（job 清空后）。
 * 转换成功时向 Main 发 durable 通知。
 */
export function finalizeCoordinatorControl(execution: CoordinatorExecution): {
  transitioned: boolean
  status: CoordinatorExecutionStatus
} {
  const result = withDatabase(execution.project_directory, (database) =>
    transaction(database, (): { transitioned: boolean; status: CoordinatorExecutionStatus } => {
      const current = readControlRow(database, execution.id)
      if (!current) return { transitioned: false, status: execution.status }
      if (current.status === "pausing") {
        const inflight = countCoordinatorInflight(database, execution.id)
        if (inflight.total > 0) return { transitioned: false, status: current.status }
        database
          .statement("UPDATE coordinator_execution SET status = 'paused' WHERE id = ? AND status = 'pausing'")
          .run(execution.id)
        persistMutation(database, execution, {
          events: [{ type: "control", action: "quiesced", status: "paused", control_epoch: current.control_epoch }],
          outbox: [
            { kind: "sync_manifest" },
            {
              kind: "notify_main",
              notification_id: `${execution.id}:paused:${current.control_epoch}`,
              message_id: MessageID.ascending(),
              session_id: execution.root_session_id,
              status: "paused",
              text: [
                `<coordinator-event execution="${execution.id}" status="paused">`,
                `执行实例 ${execution.id} 已暂停：未结束的子任务已中断，已提交产物保留，不再派发新任务。尚未提交的任务恢复后会重新派发。`,
                "现在可以按需求变更派 architect 修改蓝图并用 coordinator_graph 按 revision CAS 发布（发布不会触发执行）。",
                '确认后调用 coordinator_control({action:"resume"}) 恢复调度。',
                "</coordinator-event>",
              ].join("\n"),
            },
          ],
        })
        return { transitioned: true, status: "paused" }
      }
      if (current.status === "cancelling") {
        const inflight = countCoordinatorInflight(database, execution.id)
        if (inflight.jobs > 0) return { transitioned: false, status: current.status }
        database
          .statement(
            "UPDATE coordinator_dispatch SET state = 'superseded' " +
              "WHERE execution_id = ? AND state IN ('issued', 'claimed', 'started')",
          )
          .run(execution.id)
        database
          .statement("UPDATE coordinator_execution SET status = 'cancelled' WHERE id = ? AND status = 'cancelling'")
          .run(execution.id)
        persistMutation(database, execution, {
          events: [{ type: "control", action: "quiesced", status: "cancelled", control_epoch: current.control_epoch }],
          outbox: [
            { kind: "sync_manifest" },
            {
              kind: "notify_main",
              notification_id: `${execution.id}:cancelled`,
              message_id: MessageID.ascending(),
              session_id: execution.root_session_id,
              status: "cancelled",
              text: [
                `<coordinator-event execution="${execution.id}" status="cancelled">`,
                `执行实例 ${execution.id} 已取消（终态）：全部在途 job 已终止，派发凭据已废除。`,
                "该执行不可恢复。已产出的正式产物仍保留在 artifacts 目录供查阅。",
                '如需重新开始，用 coordinator_execution({mode:"new"}) 创建新执行实例。',
                "</coordinator-event>",
              ].join("\n"),
            },
          ],
        })
        return { transitioned: true, status: "cancelled" }
      }
      return { transitioned: false, status: current.status }
    }),
  )
  if (result.transitioned) {
    execution.status = result.status
    signalCoordinatorProject(execution.project_directory)
  }
  return result
}

export function resolveCoordinatorExecution(projectDir: string, sessionID: string): CoordinatorExecution | null {
  const project = path.resolve(projectDir)
  const execution = withDatabase(project, (database) => executionForSession(database, project, sessionID))
  if (execution) ensureExecutionDirectory(execution)
  return execution
}

export function getCoordinatorExecution(projectDir: string, executionID: string): CoordinatorExecution | null {
  const project = path.resolve(projectDir)
  const execution = withDatabase(project, (database) => executionByID(database, project, executionID))
  if (execution) ensureExecutionDirectory(execution)
  return execution
}

export function coordinatorExecutionNeedsMaintenance(execution: CoordinatorExecution) {
  return withDatabase(
    execution.project_directory,
    (database) =>
      database
        .statement(
          "SELECT EXISTS(" +
            "SELECT 1 FROM coordinator_outbox WHERE execution_id = ? AND completed_at IS NULL AND (" +
            "(dead_lettered_at IS NULL AND next_attempt_at <= ?) OR " +
            "(dead_lettered_at IS NOT NULL AND resolved_at IS NULL))" +
            ") AS needed",
        )
        .get<{ needed: number }>(execution.id, Date.now())?.needed === 1,
  )
}

export function coordinatorExecutionNeedsReconciliation(execution: CoordinatorExecution, now = Date.now()) {
  return withDatabase(
    execution.project_directory,
    (database) =>
      database
        .statement(
          "SELECT EXISTS(" +
            "SELECT 1 FROM coordinator_dispatch d JOIN coordinator_execution e ON e.id = d.execution_id " +
            "WHERE d.execution_id = ? AND e.status = 'active' AND d.control_epoch = e.control_epoch " +
            "AND d.state IN ('issued', 'claimed', 'started') " +
            "AND COALESCE(d.started_at, d.claimed_at, d.issued_at) <= ? " +
            "AND NOT EXISTS (SELECT 1 FROM coordinator_job j WHERE j.execution_id = d.execution_id " +
            "AND j.dispatch_key = d.key AND (d.job_id IS NULL OR j.id = d.job_id)) " +
            "AND NOT (d.state = 'issued' AND EXISTS (" +
            "SELECT 1 FROM coordinator_dispatch_action a WHERE a.dispatch_key = d.key))" +
            ") AS needed",
        )
        .get<{ needed: number }>(execution.id, now - DISPATCH_GRACE_MS)?.needed === 1,
  )
}

export function enqueueCoordinatorWake(execution: CoordinatorExecution, reason: string) {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => persistWake(database, execution.project_directory, execution.id, reason, Date.now())),
  )
  signalCoordinatorProject(execution.project_directory)
}

export function claimCoordinatorWakes(projectDir: string, ownerID: string, ttl = 30_000): CoordinatorWake[] {
  const project = path.resolve(projectDir)
  return withDatabase(project, (database) =>
    transaction(database, () => {
      const now = Date.now()
      const rows = database
        .statement(
          "SELECT project_directory, execution_id, reason, revision FROM coordinator_reactor_wake " +
            "WHERE completed_at IS NULL AND (claimed_by IS NULL OR claim_expires_at <= ? OR claimed_by = ?) " +
            "ORDER BY created_at LIMIT 64",
        )
        .all<CoordinatorWake>(now, ownerID)
      rows.forEach((row) =>
        database
          .statement(
            "UPDATE coordinator_reactor_wake SET claimed_by = ?, claim_expires_at = ? " +
              "WHERE project_directory = ? AND execution_id = ? AND revision = ? AND completed_at IS NULL",
          )
          .run(ownerID, now + ttl, row.project_directory, row.execution_id, row.revision),
      )
      return rows
    }),
  )
}

export function completeCoordinatorWake(wake: CoordinatorWake, ownerID: string) {
  return withDatabase(
    wake.project_directory,
    (database) =>
      database
        .statement(
          "UPDATE coordinator_reactor_wake SET completed_at = ?, claimed_by = NULL, claim_expires_at = NULL " +
            "WHERE project_directory = ? AND execution_id = ? AND revision = ? AND claimed_by = ?",
        )
        .run(Date.now(), wake.project_directory, wake.execution_id, wake.revision, ownerID).changes > 0,
  )
}

export function bindCoordinatorSession(execution: CoordinatorExecution, sessionID: string): void {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const existing = database
        .statement("SELECT execution_id FROM coordinator_session_binding WHERE session_id = ?")
        .get<{ execution_id: string }>(sessionID)
      if (existing && existing.execution_id !== execution.id) {
        throw new Error(`Session ${sessionID} is already bound to another coordinator execution`)
      }
      database
        .statement(
          "INSERT OR IGNORE INTO coordinator_session_binding (session_id, execution_id, bound_at) VALUES (?, ?, ?)",
        )
        .run(sessionID, execution.id, Date.now())
      database
        .statement(
          "INSERT OR IGNORE INTO coordinator_session_execution_history " +
            "(session_id, execution_id, activated_at, deactivated_at) VALUES (?, ?, ?, NULL)",
        )
        .run(sessionID, execution.id, Date.now())
    }),
  )
}

export function unbindCoordinatorSession(execution: CoordinatorExecution, sessionID: string): void {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      database
        .statement("DELETE FROM coordinator_session_binding WHERE session_id = ? AND execution_id = ?")
        .run(sessionID, execution.id)
      database
        .statement(
          "UPDATE coordinator_session_execution_history SET deactivated_at = ? " +
            "WHERE session_id = ? AND execution_id = ? AND deactivated_at IS NULL",
        )
        .run(Date.now(), sessionID, execution.id)
      database.statement("DELETE FROM coordinator_session_scope WHERE session_id = ?").run(sessionID)
    }),
  )
}

export function setCoordinatorSessionScope(input: {
  execution: CoordinatorExecution
  session_id: string
  role: string
  task_id?: string
  dispatch_key?: string
  workdir?: string
  spec_hash?: string
  artifact_revision?: string
}) {
  withDatabase(input.execution.project_directory, (database) =>
    database
      .statement(
        "INSERT INTO coordinator_session_scope " +
          "(session_id, execution_id, role, task_id, dispatch_key, workdir, spec_hash, artifact_revision, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(session_id) DO UPDATE SET execution_id = excluded.execution_id, role = excluded.role, " +
          "task_id = excluded.task_id, dispatch_key = excluded.dispatch_key, workdir = excluded.workdir, " +
          "spec_hash = excluded.spec_hash, artifact_revision = excluded.artifact_revision, updated_at = excluded.updated_at",
      )
      .run(
        input.session_id,
        input.execution.id,
        input.role,
        input.task_id ?? null,
        input.dispatch_key ?? null,
        input.workdir ?? ".",
        input.spec_hash ?? null,
        input.artifact_revision ?? null,
        Date.now(),
      ),
  )
}

export function coordinatorSessionScope(projectDir: string, sessionID: string): CoordinatorSessionScope | null {
  const project = path.resolve(projectDir)
  return withDatabase(project, (database) => {
    const row = database
      .statement(
        "SELECT session_id, execution_id, role, task_id, dispatch_key, workdir, spec_hash, artifact_revision " +
          "FROM coordinator_session_scope WHERE session_id = ?",
      )
      .get<{
        session_id: string
        execution_id: string
        role: string
        task_id: string | null
        dispatch_key: string | null
        workdir: string
        spec_hash: string | null
        artifact_revision: string | null
      }>(sessionID)
    if (!row) return null
    return {
      session_id: row.session_id,
      execution_id: row.execution_id,
      role: row.role,
      ...(row.task_id ? { task_id: row.task_id } : {}),
      ...(row.dispatch_key ? { dispatch_key: row.dispatch_key } : {}),
      workdir: row.workdir,
      ...(row.spec_hash ? { spec_hash: row.spec_hash } : {}),
      ...(row.artifact_revision ? { artifact_revision: row.artifact_revision } : {}),
    }
  })
}

export function coordinatorControlSessionIDs(execution: CoordinatorExecution) {
  const bound = withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT b.session_id FROM coordinator_session_binding b " +
          "LEFT JOIN coordinator_session_scope s ON s.session_id = b.session_id " +
          "WHERE b.execution_id = ? AND s.session_id IS NULL ORDER BY b.bound_at DESC",
      )
      .all<{ session_id: string }>(execution.id)
      .map((row) => row.session_id),
  )
  return [...new Set([execution.root_session_id, ...bound])]
}

export function coordinatorSessionCanControl(execution: CoordinatorExecution, sessionID: string) {
  if (execution.root_session_id === sessionID) return true
  return withDatabase(
    execution.project_directory,
    (database) =>
      database
        .statement(
          "SELECT 1 AS found FROM coordinator_session_execution_history h " +
            "LEFT JOIN coordinator_session_scope s ON s.session_id = h.session_id " +
            "WHERE h.execution_id = ? AND h.session_id = ? AND s.session_id IS NULL LIMIT 1",
        )
        .get<{ found: number }>(execution.id, sessionID)?.found === 1,
  )
}

export function releaseCoordinatorLease(execution: CoordinatorExecution, ownerID: string): void {
  withDatabase(execution.project_directory, (database) =>
    database
      .statement("DELETE FROM coordinator_scheduler_lease WHERE execution_id = ? AND owner_id = ?")
      .run(execution.id, ownerID),
  )
}

export function renewCoordinatorLease(execution: CoordinatorExecution, ownerID: string, ttl = 120_000) {
  return acquireCoordinatorLease(execution, ownerID, ttl)
}

export function registerCoordinatorJob(input: {
  execution: CoordinatorExecution
  id: string
  dispatch_key: string
  task_id: string
  role: DispatchRole
  artifact_revision?: string
  provider_id?: string
  active_job_ids?: ReadonlySet<string>
}) {
  return withDatabase(input.execution.project_directory, (database) =>
    transaction(database, () => {
      const control = readControlRow(database, input.execution.id)
      if (!control || control.status === "cancelling" || control.status === "cancelled") {
        throw new Error(
          `Cannot register job ${input.id}: execution ${input.execution.id} is ${control?.status ?? "missing"}`,
        )
      }
      const dispatch = database
        .statement("SELECT execution_id, subject_id, role, job_id, state FROM coordinator_dispatch WHERE key = ?")
        .get<{
          execution_id: string
          subject_id: string
          role: DispatchRole
          job_id: string | null
          state: string
        }>(input.dispatch_key)
      if (
        !dispatch ||
        dispatch.execution_id !== input.execution.id ||
        dispatch.subject_id !== input.task_id ||
        dispatch.role !== input.role ||
        dispatch.job_id !== input.id ||
        !["claimed", "started"].includes(dispatch.state)
      ) {
        throw new Error(`Cannot register job ${input.id}: dispatch ${input.dispatch_key} is not its active claim`)
      }
      const now = Date.now()
      orphanExpiredJobs(database, now, undefined, input.active_job_ids)
      const existing = database
        .statement("SELECT dispatch_key, owner_process_id, owner_epoch, status FROM coordinator_job WHERE id = ?")
        .get<{
          dispatch_key: string
          owner_process_id: string
          owner_epoch: number
          status: CoordinatorJobStatus
        }>(input.id)
      if (existing) {
        if (
          existing.dispatch_key !== input.dispatch_key ||
          existing.owner_process_id !== coordinatorProcessID ||
          !["claimed", "running"].includes(existing.status)
        ) {
          throw new Error(`Cannot register job ${input.id}: durable identity is already owned`)
        }
        database
          .statement(
            "UPDATE coordinator_job SET heartbeat_at = ?, lease_expires_at = ? " +
              "WHERE id = ? AND owner_process_id = ? AND owner_epoch = ?",
          )
          .run(now, now + JOB_LEASE_MS, input.id, coordinatorProcessID, existing.owner_epoch)
        database
          .statement(
            "UPDATE coordinator_concurrency_slot SET heartbeat_at = ?, expires_at = ? " +
              "WHERE job_id = ? AND owner_process_id = ? AND owner_epoch = ?",
          )
          .run(now, now + JOB_LEASE_MS, input.id, coordinatorProcessID, existing.owner_epoch)
        return { owner_epoch: existing.owner_epoch }
      }

      const counts = database
        .statement(
          "SELECT COUNT(*) AS execution_count FROM coordinator_concurrency_slot " +
            "WHERE execution_id = ? AND expires_at > ?",
        )
        .get<{ execution_count: number }>(input.execution.id, now)
      if ((counts?.execution_count ?? 0) >= control.max_concurrency) {
        throw new Error(`Coordinator execution concurrency limit ${control.max_concurrency} reached`)
      }

      const ownerEpoch =
        (database
          .statement(
            "SELECT MAX(owner_epoch) AS epoch FROM coordinator_job " +
              "WHERE execution_id = ? AND task_id = ? AND role = ?",
          )
          .get<{ epoch: number | null }>(input.execution.id, input.task_id, input.role)?.epoch ?? 0) + 1
      database
        .statement(
          "INSERT INTO coordinator_job " +
            "(id, execution_id, dispatch_key, task_id, role, artifact_revision, provider_id, owner_process_id, " +
            "owner_epoch, status, created_at, heartbeat_at, lease_expires_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)",
        )
        .run(
          input.id,
          input.execution.id,
          input.dispatch_key,
          input.task_id,
          input.role,
          input.artifact_revision ?? null,
          input.provider_id ?? null,
          coordinatorProcessID,
          ownerEpoch,
          now,
          now,
          now + JOB_LEASE_MS,
        )
      database
        .statement(
          "INSERT INTO coordinator_concurrency_slot " +
            "(id, execution_id, dispatch_key, job_id, role, provider_id, owner_process_id, owner_epoch, " +
            "acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          `slot_${ulid().toLowerCase()}`,
          input.execution.id,
          input.dispatch_key,
          input.id,
          input.role,
          input.provider_id ?? null,
          coordinatorProcessID,
          ownerEpoch,
          now,
          now,
          now + JOB_LEASE_MS,
        )
      return { owner_epoch: ownerEpoch }
    }),
  )
}

/**
 * 派发前的并发槽位预检。**非原子**——真正的上限仍由 registerCoordinatorJob 在事务内把关；
 * 这里只为把"确定没槽"的派发挡在建会话之前：撞限走到 register 才失败的话，每次都要完整走一遍
 * "建会话→领凭据→注册抛错→释放凭据→拆会话"，然后被 Reactor 下个周期原样重试（空转 churn）。
 * 预检失败 → 调用方标 waiting_capacity 等 job 结束的 wake 再试，和模型容量等待同一条恢复路径。
 */
export function coordinatorConcurrencySlotAvailable(input: {
  execution: CoordinatorExecution
  role: DispatchRole
  provider_id?: string
}): boolean {
  return withDatabase(input.execution.project_directory, (database) => {
    const now = Date.now()
    const capacity = database
      .statement(
        "SELECT e.max_concurrency, COUNT(s.id) AS execution_count FROM coordinator_execution e " +
          "LEFT JOIN coordinator_concurrency_slot s ON s.execution_id = e.id AND s.expires_at > ? " +
          "WHERE e.id = ? GROUP BY e.id",
      )
      .get<{ max_concurrency: number; execution_count: number }>(now, input.execution.id)
    return capacity !== undefined && capacity.execution_count < capacity.max_concurrency
  })
}

export function startCoordinatorJob(execution: CoordinatorExecution, id: string, ownerEpoch?: number) {
  const result = withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "UPDATE coordinator_job SET status = 'running', started_at = COALESCE(started_at, ?), heartbeat_at = ?, " +
          "lease_expires_at = ? WHERE id = ? AND execution_id = ? AND owner_process_id = ? " +
          "AND owner_epoch = COALESCE(?, owner_epoch) AND status IN ('claimed', 'running')",
      )
      .run(
        Date.now(),
        Date.now(),
        Date.now() + JOB_LEASE_MS,
        id,
        execution.id,
        coordinatorProcessID,
        ownerEpoch ?? null,
      ),
  )
  if (result.changes === 0) throw new Error(`Coordinator job ${id} is no longer owned by this process`)
}

export function heartbeatCoordinatorJob(execution: CoordinatorExecution, id: string, ownerEpoch?: number) {
  return withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const job = database
        .statement(
          "SELECT cancel_requested_at FROM coordinator_job " +
            "WHERE id = ? AND execution_id = ? AND owner_process_id = ? " +
            "AND owner_epoch = COALESCE(?, owner_epoch) AND status IN ('claimed', 'running')",
        )
        .get<{ cancel_requested_at: number | null }>(id, execution.id, coordinatorProcessID, ownerEpoch ?? null)
      if (!job) return { active: false, cancel_requested: true }
      const now = Date.now()
      database
        .statement(
          "UPDATE coordinator_job SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND owner_process_id = ? " +
            "AND owner_epoch = COALESCE(?, owner_epoch)",
        )
        .run(now, now + JOB_LEASE_MS, id, coordinatorProcessID, ownerEpoch ?? null)
      database
        .statement(
          "UPDATE coordinator_concurrency_slot SET heartbeat_at = ?, expires_at = ? WHERE job_id = ? " +
            "AND owner_process_id = ? AND owner_epoch = COALESCE(?, owner_epoch)",
        )
        .run(now, now + JOB_LEASE_MS, id, coordinatorProcessID, ownerEpoch ?? null)
      return { active: true, cancel_requested: job.cancel_requested_at !== null }
    }),
  )
}

export function finishCoordinatorJob(
  execution: CoordinatorExecution,
  id: string,
  status: "completed" | "error" | "cancelled",
  detail?: string,
  ownerEpoch?: number,
) {
  const finished = withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      // Milestone advisories need their tail risks and verdict intact. The tick
      // persists this dispatch-bound report as a readable artifact; ordinary job
      // summaries and all errors retain their existing 60k character budget.
      const fullMilestoneReport =
        status === "completed" &&
        detail !== undefined &&
        detail.length > 60_000 &&
        database
          .statement(
            "SELECT 1 AS found FROM coordinator_job j " +
              "JOIN coordinator_dispatch d ON d.key = j.dispatch_key AND d.execution_id = j.execution_id " +
              "JOIN coordinator_dispatch_action a ON a.dispatch_key = d.key " +
              "WHERE j.id = ? AND j.execution_id = ? AND j.role = 'architect' AND d.role = 'architect' " +
              "AND d.subject_id = j.task_id AND d.job_id = j.id " +
              "AND a.action = 'milestone_review' AND a.subagent_type = 'architect'",
          )
          .get<{ found: number }>(id, execution.id)?.found === 1
      const result = database
        .statement(
          `UPDATE coordinator_job SET status = ?, heartbeat_at = ?, finished_at = ?, ${
            status === "completed" ? "output" : "error"
          } = ? WHERE id = ? AND execution_id = ? AND owner_process_id = ? ` +
            "AND owner_epoch = COALESCE(?, owner_epoch) AND status IN ('claimed', 'running')",
        )
        .run(
          status,
          Date.now(),
          Date.now(),
          (fullMilestoneReport ? detail : detail?.slice(0, 60_000)) ?? null,
          id,
          execution.id,
          coordinatorProcessID,
          ownerEpoch ?? null,
        )
      if (result.changes > 0) {
        database.statement("DELETE FROM coordinator_concurrency_slot WHERE job_id = ?").run(id)
        persistWake(database, execution.project_directory, execution.id, `job_${status}`, Date.now())
      }
      return result.changes > 0
    }),
  )
  if (finished) signalCoordinatorProject(execution.project_directory)
  return finished
}

export function recordCoordinatorJobUsage(
  execution: CoordinatorExecution,
  usage: Omit<CoordinatorJobUsage, "execution_id" | "recorded_at">,
) {
  withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "INSERT INTO coordinator_job_usage " +
          "(job_id, execution_id, model_turns, tokens_input, tokens_output, tokens_reasoning, " +
          "tokens_cache_read, tokens_cache_write, cost, tool_calls, read_calls, read_bytes, tool_usage, " +
          "context_profile, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(job_id) DO UPDATE SET model_turns = excluded.model_turns, " +
          "tokens_input = excluded.tokens_input, tokens_output = excluded.tokens_output, " +
          "tokens_reasoning = excluded.tokens_reasoning, tokens_cache_read = excluded.tokens_cache_read, " +
          "tokens_cache_write = excluded.tokens_cache_write, cost = excluded.cost, " +
          "tool_calls = excluded.tool_calls, read_calls = excluded.read_calls, read_bytes = excluded.read_bytes, " +
          "tool_usage = excluded.tool_usage, context_profile = excluded.context_profile, " +
          "recorded_at = excluded.recorded_at",
      )
      .run(
        usage.job_id,
        execution.id,
        usage.model_turns,
        usage.tokens_input,
        usage.tokens_output,
        usage.tokens_reasoning,
        usage.tokens_cache_read,
        usage.tokens_cache_write,
        usage.cost,
        usage.tool_calls,
        usage.read_calls,
        usage.read_bytes,
        JSON.stringify(usage.tool_usage),
        JSON.stringify(usage.context_profile),
        Date.now(),
      ),
  )
}

export function listCoordinatorJobUsage(execution: CoordinatorExecution): CoordinatorJobUsage[] {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT job_id, execution_id, model_turns, tokens_input, tokens_output, tokens_reasoning, " +
          "tokens_cache_read, tokens_cache_write, cost, tool_calls, read_calls, read_bytes, tool_usage, " +
          "context_profile, recorded_at FROM coordinator_job_usage WHERE execution_id = ? ORDER BY recorded_at",
      )
      .all<
        Omit<CoordinatorJobUsage, "tool_usage" | "context_profile"> & { tool_usage: string; context_profile: string }
      >(execution.id)
      .map((row) => ({
        ...row,
        tool_usage: JSON.parse(row.tool_usage) as Record<string, number>,
        context_profile: JSON.parse(row.context_profile) as unknown[],
      })),
  )
}

export function readCoordinatorInspectionCache(
  execution: CoordinatorExecution,
  identity: Pick<
    CoordinatorInspectionCache,
    "task_id" | "spec_hash" | "artifact_hash" | "verification_hash" | "policy_version"
  >,
): CoordinatorInspectionCache | null {
  return withDatabase(execution.project_directory, (database) => {
    const row = database
      .statement(
        "SELECT cache_key, execution_id, task_id, spec_hash, artifact_hash, verification_hash, policy_version, " +
          "verdict, reasons, report, created_at FROM coordinator_inspection_cache WHERE execution_id = ? " +
          "AND task_id = ? AND spec_hash = ? AND artifact_hash = ? AND verification_hash = ? AND policy_version = ?",
      )
      .get<
        Omit<CoordinatorInspectionCache, "reasons"> & { reasons: string }
      >(execution.id, identity.task_id, identity.spec_hash, identity.artifact_hash, identity.verification_hash, identity.policy_version)
    return row ? { ...row, reasons: JSON.parse(row.reasons) as string[] } : null
  })
}

export function writeCoordinatorInspectionCache(
  execution: CoordinatorExecution,
  input: Omit<CoordinatorInspectionCache, "execution_id" | "verdict" | "created_at">,
) {
  withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "INSERT INTO coordinator_inspection_cache " +
          "(cache_key, execution_id, task_id, spec_hash, artifact_hash, verification_hash, policy_version, " +
          "verdict, reasons, report, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pass', ?, ?, ?) " +
          "ON CONFLICT(cache_key) DO UPDATE SET reasons = excluded.reasons, report = excluded.report, " +
          "created_at = excluded.created_at",
      )
      .run(
        input.cache_key,
        execution.id,
        input.task_id,
        input.spec_hash,
        input.artifact_hash,
        input.verification_hash,
        input.policy_version,
        JSON.stringify(input.reasons),
        input.report,
        Date.now(),
      ),
  )
}

export function orphanStaleCoordinatorJobs(execution: CoordinatorExecution, activeJobIDs?: ReadonlySet<string>) {
  const count = withDatabase(execution.project_directory, (database) =>
    transaction(database, () => orphanExpiredJobs(database, Date.now(), execution.id, activeJobIDs)),
  )
  if (count > 0) {
    enqueueCoordinatorWake(execution, "job_orphaned")
  }
  return count
}

export function listCoordinatorJobs(execution: CoordinatorExecution, staleAfter = JOB_LEASE_MS): CoordinatorJob[] {
  const now = Date.now()
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT id, execution_id, dispatch_key, task_id, role, artifact_revision, provider_id, owner_process_id, " +
          "owner_epoch, status, created_at, started_at, heartbeat_at, lease_expires_at, finished_at, " +
          "cancel_requested_at, output, error " +
          "FROM coordinator_job WHERE execution_id = ? ORDER BY created_at",
      )
      .all<CoordinatorJobRow>(execution.id)
      .map((row) => {
        const job = coordinatorJobFromRow(row)
        if (!["claimed", "running"].includes(job.status) || now - job.heartbeat_at <= staleAfter) return job
        return {
          ...job,
          status: "error" as const,
          // This read-only projection ends at heartbeat expiry. A persisted orphan keeps
          // the time its owner loss was actually reconciled, rather than this inferred boundary.
          finished_at: job.heartbeat_at + staleAfter,
          error: "Coordinator job owner heartbeat expired; its dispatch may be recovered",
        }
      }),
  )
}

export function requestCoordinatorJobCancellation(execution: CoordinatorExecution, id: string) {
  withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "UPDATE coordinator_job SET cancel_requested_at = COALESCE(cancel_requested_at, ?) " +
          "WHERE id = ? AND execution_id = ? AND status IN ('claimed', 'running')",
      )
      .run(Date.now(), id, execution.id),
  )
}

export function listCoordinatorOutbox(execution: CoordinatorExecution): CoordinatorOutboxRecord[] {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT id, execution_id, kind, payload, created_at, attempts FROM coordinator_outbox " +
          "WHERE execution_id = ? AND completed_at IS NULL AND dead_lettered_at IS NULL ORDER BY created_at",
      )
      .all<{
        id: string
        execution_id: string
        kind: CoordinatorOutboxInput["kind"]
        payload: string
        created_at: number
        attempts: number
      }>(execution.id)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) as CoordinatorOutboxInput })),
  )
}

export function claimCoordinatorOutbox(
  execution: CoordinatorExecution,
  ownerID: string,
  ttl = 30_000,
  kinds?: ReadonlyArray<CoordinatorOutboxInput["kind"]>,
): CoordinatorOutboxRecord[] {
  return withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const now = Date.now()
      const kindFilter = kinds?.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : ""
      const rows = database
        .statement(
          "SELECT id, execution_id, kind, payload, created_at, attempts FROM coordinator_outbox " +
            "WHERE execution_id = ? AND completed_at IS NULL AND dead_lettered_at IS NULL AND next_attempt_at <= ? " +
            `AND (claimed_by IS NULL OR claim_expires_at <= ? OR claimed_by = ?)${kindFilter} ORDER BY created_at LIMIT 32`,
        )
        .all<{
          id: string
          execution_id: string
          kind: CoordinatorOutboxInput["kind"]
          payload: string
          created_at: number
          attempts: number
        }>(execution.id, now, now, ownerID, ...(kinds ?? []))
      rows.forEach((row) =>
        database
          .statement(
            "UPDATE coordinator_outbox SET claimed_by = ?, claim_expires_at = ? " +
              "WHERE id = ? AND completed_at IS NULL AND dead_lettered_at IS NULL",
          )
          .run(ownerID, now + ttl, row.id),
      )
      return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) as CoordinatorOutboxInput }))
    }),
  )
}

export function completeCoordinatorOutbox(
  execution: CoordinatorExecution,
  record: CoordinatorOutboxRecord,
  ownerID?: string,
) {
  const completed = withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const completed = database
        .statement(
          "UPDATE coordinator_outbox SET completed_at = ?, attempts = attempts + 1, claimed_by = NULL, " +
            "claim_expires_at = NULL WHERE id = ? AND (? IS NULL OR claimed_by = ?)",
        )
        .run(Date.now(), record.id, ownerID ?? null, ownerID ?? null)
      if (completed.changes === 0) return false
      if (
        record.payload.kind === "publish_file" &&
        record.payload.task_id &&
        record.payload.artifact_revision &&
        record.payload.commit_artifact === true
      ) {
        database
          .statement(
            "UPDATE coordinator_attempt SET status = 'committed', manifest_path = ?, manifest_sha256 = ? " +
              "WHERE execution_id = ? AND task_id = ? AND revision = ?",
          )
          .run(
            record.payload.target,
            record.payload.expected_sha256,
            execution.id,
            record.payload.task_id,
            record.payload.artifact_revision,
          )
      }
      persistWake(database, execution.project_directory, execution.id, "outbox_completed", Date.now())
      return true
    }),
  )
  if (completed) signalCoordinatorProject(execution.project_directory)
}

export function failCoordinatorOutbox(execution: CoordinatorExecution, id: string, error: string, ownerID?: string) {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const row = database
        .statement("SELECT attempts FROM coordinator_outbox WHERE id = ? AND (? IS NULL OR claimed_by = ?)")
        .get<{ attempts: number }>(id, ownerID ?? null, ownerID ?? null)
      if (!row) return
      const attempts = row.attempts + 1
      database
        .statement(
          "UPDATE coordinator_outbox SET attempts = ?, last_error = ?, next_attempt_at = ?, claimed_by = NULL, " +
            "claim_expires_at = NULL, dead_lettered_at = ? WHERE id = ?",
        )
        .run(
          attempts,
          error.slice(0, 1500),
          Date.now() + Math.min(60_000, 500 * 2 ** Math.min(attempts, 7)),
          attempts >= 10 ? Date.now() : null,
          id,
        )
    }),
  )
  signalCoordinatorProject(execution.project_directory)
}

export function listCoordinatorDeadLetters(execution: CoordinatorExecution, includeResolved = false) {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT id, execution_id, kind, payload, created_at, attempts, dead_lettered_at, last_error, " +
          "resolved_at, resolution FROM coordinator_outbox WHERE execution_id = ? AND dead_lettered_at IS NOT NULL " +
          `${includeResolved ? "" : "AND resolved_at IS NULL "}ORDER BY dead_lettered_at`,
      )
      .all<{
        id: string
        execution_id: string
        kind: CoordinatorOutboxInput["kind"]
        payload: string
        created_at: number
        attempts: number
        dead_lettered_at: number
        last_error: string | null
        resolved_at: number | null
        resolution: string | null
      }>(execution.id)
      .map(
        (row): CoordinatorDeadLetter => ({
          id: row.id,
          execution_id: row.execution_id,
          kind: row.kind,
          payload: JSON.parse(row.payload) as CoordinatorOutboxInput,
          created_at: row.created_at,
          attempts: row.attempts,
          dead_lettered_at: row.dead_lettered_at,
          ...(row.last_error ? { last_error: row.last_error } : {}),
          ...(row.resolved_at ? { resolved_at: row.resolved_at } : {}),
          ...(row.resolution ? { resolution: row.resolution } : {}),
        }),
      ),
  )
}

export function retryCoordinatorDeadLetter(execution: CoordinatorExecution, id: string) {
  const changed = withDatabase(
    execution.project_directory,
    (database) =>
      database
        .statement(
          "UPDATE coordinator_outbox SET attempts = 0, next_attempt_at = ?, claimed_by = NULL, last_error = NULL, " +
            "claim_expires_at = NULL, dead_lettered_at = NULL, resolved_at = NULL, resolution = NULL " +
            "WHERE id = ? AND execution_id = ? AND dead_lettered_at IS NOT NULL AND resolved_at IS NULL",
        )
        .run(Date.now(), id, execution.id).changes,
  )
  if (!changed) return false
  enqueueCoordinatorWake(execution, "dead_letter_retry")
  return true
}

export function resolveCoordinatorDeadLetter(execution: CoordinatorExecution, id: string, resolution: string) {
  return (
    withDatabase(
      execution.project_directory,
      (database) =>
        database
          .statement(
            "UPDATE coordinator_outbox SET resolved_at = ?, resolution = ?, claimed_by = NULL, claim_expires_at = NULL " +
              "WHERE id = ? AND execution_id = ? AND dead_lettered_at IS NOT NULL AND resolved_at IS NULL",
          )
          .run(Date.now(), resolution.trim().slice(0, 500), id, execution.id).changes,
    ) > 0
  )
}

/** 独立向 Main 发一条 durable 通知（走 outbox，幂等键 = notification_id）：Reactor 用它上报引擎级故障。 */
export function enqueueCoordinatorMainNotification(
  execution: CoordinatorExecution,
  input: {
    notification_id: string
    message_id?: string
    status: "running" | "completed" | "blocked" | "failed" | "paused" | "cancelled" | "warning"
    text: string
    interaction?: import("./coordinator-main-notifier").WorkflowInteraction
    recordOnly?: boolean
  },
) {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () =>
      persistMutation(database, execution, {
        outbox: [
          {
            kind: "notify_main",
            notification_id: input.notification_id,
            message_id: input.message_id ?? MessageID.ascending(),
            session_id: execution.root_session_id,
            status: input.status,
            text: input.text,
            ...(input.interaction ? { interaction: input.interaction } : {}),
            ...(input.recordOnly ? { recordOnly: true } : {}),
          },
        ],
      }),
    ),
  )
  signalCoordinatorProject(execution.project_directory)
}

/** 独立落一条持久事件（不依赖 runtime 写事务）：Reactor 用它把静默异常变成可见证据。 */
export function recordCoordinatorEvent(execution: CoordinatorExecution, event: CoordinatorEventInput) {
  withDatabase(execution.project_directory, (database) =>
    database
      .statement("INSERT INTO coordinator_event (id, execution_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(`evt_${ulid().toLowerCase()}`, execution.id, event.type, JSON.stringify(event), Date.now()),
  )
}

export function readCoordinatorEvents(execution: CoordinatorExecution) {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT id, type, payload, created_at FROM coordinator_event WHERE execution_id = ? ORDER BY created_at",
      )
      .all<{ id: string; type: string; payload: string; created_at: number }>(execution.id)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) as CoordinatorEventInput })),
  )
}

/** Historical stop times must not be inferred from subsequently updated child sessions. */
export function coordinatorExecutionFinishedAt(execution: CoordinatorExecution): number | undefined {
  if (execution.status !== "cancelled" && execution.status !== "completed") return
  return withDatabase(
    execution.project_directory,
    (database) =>
      database
        .statement(
          "SELECT MAX(created_at) AS finished_at FROM (" +
            "SELECT created_at FROM coordinator_event WHERE execution_id = ? AND type = 'control' " +
            "AND (json_extract(payload, '$.action') = 'cancel_execution' OR json_extract(payload, '$.status') = 'cancelled') " +
            "UNION ALL SELECT created_at FROM coordinator_outbox WHERE execution_id = ? AND kind = 'notify_main' " +
            "AND json_extract(payload, '$.status') = 'completed')",
        )
        .get<{ finished_at: number | null }>(execution.id, execution.id)?.finished_at ?? undefined,
  )
}

export function readCoordinatorAttempt(execution: CoordinatorExecution, taskID: string, revision: string) {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT status, worker_job_id, committed_at, manifest_path, manifest_sha256 FROM coordinator_attempt " +
          "WHERE execution_id = ? AND task_id = ? AND revision = ?",
      )
      .get<{
        status: "open" | "staged" | "committed" | "invalid"
        worker_job_id: string | null
        committed_at: number | null
        manifest_path: string | null
        manifest_sha256: string | null
      }>(execution.id, taskID, revision),
  )
}

export function listCoordinatorDispatchActions(execution: CoordinatorExecution): CoordinatorDispatchAction[] {
  return withDatabase(execution.project_directory, (database) =>
    database
      .statement(
        "SELECT a.action, d.subject_id AS task_id, a.dispatch_key, a.subagent_type, a.prompt, a.description, " +
          "a.workdir, a.spec_hash, a.waiting_capacity " +
          "FROM coordinator_dispatch_action a JOIN coordinator_dispatch d ON d.key = a.dispatch_key " +
          "JOIN coordinator_execution e ON e.id = d.execution_id " +
          "WHERE d.execution_id = ? AND d.state = 'issued' " +
          "AND e.status = 'active' AND d.control_epoch = e.control_epoch ORDER BY a.created_at",
      )
      .all<
        Omit<CoordinatorDispatchAction, "spec_hash" | "waiting_capacity"> & {
          spec_hash: string | null
          waiting_capacity: number
        }
      >(execution.id)
      .map((action) => ({
        action: action.action,
        task_id: action.task_id,
        dispatch_key: action.dispatch_key,
        subagent_type: action.subagent_type,
        prompt: action.prompt,
        description: action.description,
        workdir: action.workdir,
        ...(action.spec_hash ? { spec_hash: action.spec_hash } : {}),
        waiting_capacity: action.waiting_capacity === 1,
      })),
  )
}

export function setCoordinatorDispatchCapacityWaiting(
  execution: CoordinatorExecution,
  dispatchKey: string,
  waiting: boolean,
) {
  return (
    withDatabase(
      execution.project_directory,
      (database) =>
        database
          .statement(
            "UPDATE coordinator_dispatch_action SET waiting_capacity = ? WHERE dispatch_key = ? AND EXISTS (" +
              "SELECT 1 FROM coordinator_dispatch WHERE key = ? AND execution_id = ? AND state = 'issued')",
          )
          .run(waiting ? 1 : 0, dispatchKey, dispatchKey, execution.id).changes,
    ) > 0
  )
}

export function coordinatorDispatchIsIssued(projectDir: string, key: string) {
  return withDatabase(
    projectDir,
    (database) =>
      database.statement("SELECT state FROM coordinator_dispatch WHERE key = ?").get<{ state: string }>(key)?.state ===
      "issued",
  )
}

export function coordinatorSessionJob(projectDir: string, sessionID: string): CoordinatorJob | null {
  const project = path.resolve(projectDir)
  return withDatabase(project, (database) => {
    const row = database
      .statement(
        "SELECT id, execution_id, dispatch_key, task_id, role, artifact_revision, provider_id, owner_process_id, " +
          "owner_epoch, status, created_at, started_at, heartbeat_at, lease_expires_at, finished_at, " +
          "cancel_requested_at, output, error " +
          "FROM coordinator_job WHERE id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get<CoordinatorJobRow>(sessionID)
    return row ? coordinatorJobFromRow(row) : null
  })
}

export function readTaskGraph(execution: CoordinatorExecution): TaskGraph | null {
  return readTaskGraphSnapshot(execution)?.graph ?? null
}

export function readTaskGraphSnapshot(execution: CoordinatorExecution): CoordinatorTaskGraphSnapshot | null {
  const stored = withDatabase(execution.project_directory, (database) =>
    database
      .statement("SELECT revision, graph_hash, data, published_at FROM coordinator_task_graph WHERE execution_id = ?")
      .get<{ revision: number; graph_hash: string; data: string; published_at: number }>(execution.id),
  )
  if (stored) {
    const graph = JSON.parse(stored.data) as TaskGraph
    execution.graph_revision = stored.revision
    execution.graph_hash = stored.graph_hash
    return { revision: stored.revision, graph_hash: stored.graph_hash, graph, published_at: stored.published_at }
  }
  // The canonical path also holds Architect's unpublished edits. Inspection must
  // neither overwrite them nor promote a draft through the weaker system rules.
  // Older explicit imports and executions created before schema v4 predate
  // durable graph rows. Retain read-only recovery of those histories, without
  // treating a newly authored draft as a graph that was already in use.
  if (execution.graph_revision !== 0 || execution.graph_hash) return null
  const legacy =
    execution.legacy ||
    withDatabase(execution.project_directory, (database) => {
      const migration = database
        .statement("SELECT applied_at FROM coordinator_schema WHERE version = 4")
        .get<{ applied_at: number }>()
      return migration !== null && migration !== undefined && execution.created_at < migration.applied_at
    })
  if (!legacy) return null
  try {
    const graph = JSON.parse(fs.readFileSync(taskGraphPath(execution), "utf-8")) as TaskGraph
    if (validateTaskGraph(graph, execution.project_directory).length) return null
    return {
      revision: 0,
      graph_hash: createHash("sha256").update(canonicalJson(graph)).digest("hex"),
      graph,
      published_at: execution.created_at,
    }
  } catch {
    return null
  }
}

export function writeTaskGraph(
  execution: CoordinatorExecution,
  graph: TaskGraph,
  source: "system" | "user" = "system",
): void {
  const current = readTaskGraphSnapshot(execution)
  publishTaskGraph(execution, graph, current?.revision ?? 0, source)
}

export function publishTaskGraph(
  execution: CoordinatorExecution,
  graph: TaskGraph,
  expectedRevision: number,
  source: "system" | "user" = "system",
): CoordinatorTaskGraphSnapshot {
  const errors =
    source === "user"
      ? validateTaskGraphForPublish(graph, execution.project_directory)
      : validateTaskGraph(graph, execution.project_directory)
  if (errors.length > 0) throw new Error(`Task graph is invalid: ${errors.join("; ")}`)
  if (source === "user") {
    const manifestErrors = validateManifestOutputContract(execution, graph)
    if (manifestErrors.length > 0) throw new Error(`Task graph is invalid: ${manifestErrors.join("; ")}`)
  }
  const data = canonicalJson(graph)
  const graphHash = createHash("sha256").update(data).digest("hex")
  const requestedAt = Date.now()
  const published = withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const current = database
        .statement("SELECT revision, graph_hash, data, published_at FROM coordinator_task_graph WHERE execution_id = ?")
        .get<{ revision: number; graph_hash: string; data: string; published_at: number }>(execution.id)
      const actual = current?.revision ?? 0
      if (actual !== expectedRevision) {
        throw new Error(
          `Coordinator task graph revision conflict for ${execution.id}: expected ${expectedRevision}, actual ${actual}`,
        )
      }
      if (current?.graph_hash === graphHash) {
        return {
          revision: current.revision,
          published_at: current.published_at,
          changed: false,
          previous_hash: current.graph_hash,
        }
      }
      const runtime = readRuntimeFile(database, execution)
      if (runtime) {
        const conflicts = runtimeGraphConflicts(graph, runtime)
        if (conflicts.length > 0) throw new Error(`Task graph conflicts with runtime: ${conflicts.join("; ")}`)
      }
      // 用户/architect 发布走事务内守卫；system 是 tick 的规范化投影回写，不受控制状态限制
      if (source === "user") {
        const control = readControlRow(database, execution.id)
        if (!control || !["active", "paused"].includes(control.status)) {
          throw new Error(
            `执行状态 ${control?.status ?? "missing"} 不接受蓝图发布：pausing 等静默完成（paused）后再发布；cancelling/cancelled/completed 为终局`,
          )
        }
        if (current && runtime) {
          const previous = new Map((JSON.parse(current.data) as TaskGraph).tasks.map((task) => [task.id, task]))
          const guarded: string[] = []
          const dependencyDemoted: string[] = []
          const workdirDemoted: string[] = []
          const repairedSpecs: Array<{ task_id: string; revalidate: boolean; blocked_code?: TaskBlockCode }> = []
          for (const task of graph.tasks) {
            const before = previous.get(task.id)
            if (before === undefined || canonicalJson(before) === canonicalJson(task)) continue
            const state = runtime.tasks[task.id]?.state.kind
            if (state === undefined) continue
            if (state.startsWith("worker_") || state.startsWith("reviewer_")) {
              guarded.push(
                `${task.id}（state=${state}）在途中，规格不可静默变更；先 coordinator_control cancel_task/retry_task 或 pause 等其收尾`,
              )
            }
            if (state === "completed") {
              guarded.push(`${task.id} 已完成，有正式产物，禁止改写规格；变更请新增替代任务实现（completed 不可取消）`)
            }
            const taskRuntime = runtime.tasks[task.id]
            if (taskRuntime?.state.kind === "blocked") {
              const blockedCode = taskRuntime.state.code
              const dependenciesChanged =
                canonicalJson(before.dependencies ?? []) !== canonicalJson(task.dependencies ?? [])
              const productionContractChanged =
                dependenciesChanged ||
                before.description !== task.description ||
                before.prompt !== task.prompt ||
                before.domain_ref !== task.domain_ref ||
                canonicalJson(before.outputs ?? []) !== canonicalJson(task.outputs ?? []) ||
                canonicalJson(before.artifact_outputs ?? []) !== canonicalJson(task.artifact_outputs ?? []) ||
                canonicalJson(before.constraints ?? {}) !== canonicalJson(task.constraints ?? {})
              const revalidate = !productionContractChanged && taskRuntime.artifact_committed_at !== undefined
              if (!revalidate) {
                setTaskWaiting(taskRuntime)
              } else {
                setTaskState(taskRuntime, { kind: "review_ready" })
              }
              repairedSpecs.push({
                task_id: task.id,
                revalidate,
                ...(blockedCode ? { blocked_code: blockedCode } : {}),
              })
              // 说明、失败履历和产物基线都绑定旧规格。沿用它们会让新 outputs 继续被旧路径/旧失败提示覆盖。
              taskRuntime.clarification = undefined
              taskRuntime.failure_history = undefined
              taskRuntime.output_baseline = undefined
              taskRuntime.artifact_baseline = undefined
              taskRuntime.review_invalid_count = 0
              taskRuntime.review_failure_count = 0
              taskRuntime.retry_count = 0
              taskRuntime.dispatch_recovery_count = 0
            }
            // review_ready 改验收标准/范围 → 保留产物按新规格复审；但改依赖 = 旧产物没读过新上游，必须退回重产
            if (
              state === "review_ready" &&
              canonicalJson(before.dependencies ?? []) !== canonicalJson(task.dependencies ?? [])
            ) {
              dependencyDemoted.push(task.id)
            }
            if (state === "review_ready" && effectiveTaskWorkdir(before) !== effectiveTaskWorkdir(task)) {
              workdirDemoted.push(task.id)
            }
          }
          if (guarded.length > 0) throw new Error(`蓝图发布被拒绝：\n${guarded.join("\n")}`)
          for (const taskID of new Set([...dependencyDemoted, ...workdirDemoted])) {
            setTaskWaiting(runtime.tasks[taskID]!)
          }
          if (dependencyDemoted.length > 0) {
            persistMutation(database, execution, {
              events: [{ type: "spec_dependency_rework", tasks: dependencyDemoted, revision: actual + 1 }],
            })
          }
          if (workdirDemoted.length > 0) {
            persistMutation(database, execution, {
              events: [{ type: "spec_workdir_rework", tasks: workdirDemoted, revision: actual + 1 }],
            })
          }
          if (repairedSpecs.length > 0) {
            persistMutation(database, execution, {
              events: [{ type: "blocked_spec_repaired", tasks: repairedSpecs, revision: actual + 1 }],
            })
          }
        }
      }
      const next = actual + 1
      if (runtime) {
        runtime.graph_revision = next
        runtime.graph_hash = graphHash
        writeRuntime(database, execution, runtime)
      }
      database
        .statement(
          "INSERT INTO coordinator_task_graph (execution_id, revision, graph_hash, data, published_at) " +
            "VALUES (?, ?, ?, ?, ?) ON CONFLICT(execution_id) DO UPDATE SET revision = excluded.revision, " +
            "graph_hash = excluded.graph_hash, data = excluded.data, published_at = excluded.published_at",
        )
        .run(execution.id, next, graphHash, data, requestedAt)
      database
        .statement("UPDATE coordinator_execution SET graph_revision = ?, graph_hash = ?, description = ? WHERE id = ?")
        .run(next, graphHash, graph.description?.trim() || null, execution.id)
      // System publications only normalize the running graph; they are not new blueprints.
      if (source === "user") {
        const summary = `蓝图已发布：${execution.label ?? execution.id}，修订 ${next}，${graph.tasks.length} 个任务。`
        const text = [
          summary,
          ...(graph.description ? [`范围：${graph.description.trim()}`] : []),
          `阶段：${graph.phases?.map((phase) => `${phase.id}. ${phase.name}`).join("；") || "未声明"}`,
          `任务：${graph.tasks.map((task) => `${task.id}: ${task.title}${task.phase === undefined ? "" : `（阶段 ${task.phase}）`}`).join("；")}`,
          `执行状态：${readControlRow(database, execution.id)?.status}。蓝图发布本身不变更执行状态。`,
        ].join("\n")
        persistMutation(database, execution, {
          outbox: [
            {
              kind: "notify_main",
              notification_id: `${execution.id}:blueprint:published:${next}`,
              message_id: MessageID.ascending(),
              session_id: execution.root_session_id,
              status: "running",
              summary,
              text,
              interaction: {
                kind: "blueprint",
                event: "published",
                requestID: `${execution.id}:graph:${next}`,
                sourceSessionID: execution.root_session_id,
                executionID: execution.id,
                text,
              },
            },
          ],
        })
      }
      persistWake(database, execution.project_directory, execution.id, "graph_published", requestedAt)
      return { revision: next, published_at: requestedAt, changed: true, previous_hash: current?.graph_hash }
    }),
  )
  const projection = taskGraphPath(execution)
  // Reactor normalization may advance durable state while Architect edits the
  // same path. Only an explicit publication may replace that unpublished draft.
  if (
    source === "user" ||
    !fs.existsSync(projection) ||
    (published.previous_hash !== undefined && readJsonHash(projection) === published.previous_hash)
  ) {
    writeTaskGraphProjection(projection, JSON.parse(data))
  }
  execution.graph_revision = published.revision
  execution.graph_hash = graphHash
  // A published graph may replace the original goal. An omitted description is
  // unknown, not permission to keep presenting the obsolete launch description.
  execution.description = graph.description?.trim() || undefined
  const cost = estimateTaskGraphCost(graph)
  if (published.changed && execution.context_protocol === "capsule_v1" && cost.warnings.length > 0) {
    recordCoordinatorEvent(execution, {
      type: "graph_cost_warning",
      ...cost,
      justification: graph.cost_justification?.trim() || null,
    })
  }
  if (published.changed) signalCoordinatorProject(execution.project_directory)
  return {
    revision: published.revision,
    graph_hash: graphHash,
    graph: JSON.parse(data) as TaskGraph,
    published_at: published.published_at,
  }
}

export function readTaskRuntime(execution: CoordinatorExecution, graph: TaskGraph): TaskRuntimeFile {
  const graphHash = createHash("sha256").update(canonicalJson(graph)).digest("hex")
  if (execution.graph_hash && execution.graph_hash !== graphHash) {
    throw new Error(`Coordinator runtime received a graph that is not revision ${execution.graph_revision}`)
  }
  const stored = withDatabase(execution.project_directory, (database) => readRuntimeFile(database, execution))
  const runtime = stored ?? readLegacyRuntime(execution) ?? migrateRuntime(graph, execution)
  const approvalStateUpgraded = upgradeRemovedApprovalState(runtime)
  const needsGraphAdoption = runtime.graph_revision === 0 && execution.graph_revision > 0

  if (
    execution.graph_revision > 0 &&
    runtime.graph_revision > 0 &&
    runtime.graph_revision !== execution.graph_revision
  ) {
    throw new Error(
      `Coordinator runtime graph revision mismatch for ${execution.id}: runtime ${runtime.graph_revision}, graph ${execution.graph_revision}`,
    )
  }
  if (needsGraphAdoption) {
    runtime.graph_revision = execution.graph_revision
    runtime.graph_hash = execution.graph_hash
  }

  graph.tasks.forEach((task) => {
    if (!runtime.tasks[task.id]) runtime.tasks[task.id] = migrateTask(task)
    runtime.tasks[task.id].review_failure_count ??= 0
  })
  graph.phases?.forEach((phase) => {
    if (!runtime.phases[String(phase.id)]) runtime.phases[String(phase.id)] = migratePhase(phase)
  })
  const taskIDs = new Set(graph.tasks.map((task) => task.id))
  Object.entries(runtime.tasks)
    .filter(([taskID, task]) => !taskIDs.has(taskID) && task.state.kind === "waiting")
    .forEach(([taskID]) => delete runtime.tasks[taskID])
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      if (stored && (needsGraphAdoption || approvalStateUpgraded)) {
        writeRuntime(database, execution, runtime)
        if (approvalStateUpgraded) {
          persistWake(database, execution.project_directory, execution.id, "removed_approval_state", Date.now())
        }
        return
      }
      initializeNormalizedRuntime(database, execution, runtime)
      if (approvalStateUpgraded) {
        persistWake(database, execution.project_directory, execution.id, "removed_approval_state", Date.now())
      }
    }),
  )
  if (approvalStateUpgraded) signalCoordinatorProject(execution.project_directory)
  return runtime
}

export function validateTaskGraph(graph: TaskGraph, projectDirectory?: string): string[] {
  const rawGraph = graph as unknown
  if (!rawGraph || typeof rawGraph !== "object" || Array.isArray(rawGraph)) {
    return ["任务图必须是 JSON 对象"]
  }
  if (graph.description !== undefined && (typeof graph.description !== "string" || !graph.description.trim())) {
    return ["任务图 description 必须是非空文字"]
  }
  const rawTasks = (rawGraph as { tasks?: unknown }).tasks
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return ["任务图 tasks 必须是非空数组"]
  }
  const invalidTaskObjects = rawTasks.flatMap((task, index) =>
    task && typeof task === "object" && !Array.isArray(task) ? [] : [`任务 #${index + 1}: 必须是 JSON 对象`],
  )
  if (invalidTaskObjects.length > 0) return invalidTaskObjects
  const rawPhases = (rawGraph as { phases?: unknown }).phases
  if (rawPhases !== undefined && !Array.isArray(rawPhases)) return ["任务图 phases 必须是数组"]
  if (
    Array.isArray(rawPhases) &&
    rawPhases.some((phase) => !phase || typeof phase !== "object" || Array.isArray(phase))
  ) {
    return ["任务图 phases 的每一项都必须是 JSON 对象"]
  }
  const taskIDs = graph.tasks.map((task) => (task as { id?: unknown }).id)
  const phaseIDs = (graph.phases ?? []).map((phase) => (phase as { id?: unknown }).id)
  const duplicateTasks = [...new Set(taskIDs.filter((taskID, index) => taskIDs.indexOf(taskID) !== index))]
  const taskPathKeys = taskIDs
    .filter((taskID): taskID is string => typeof taskID === "string")
    .map((taskID) => taskID.toLowerCase())
  const duplicateTaskPaths = [
    ...new Set(taskPathKeys.filter((taskID, index) => taskPathKeys.indexOf(taskID) !== index)),
  ].filter(
    (pathKey) =>
      new Set(
        taskIDs.filter((taskID): taskID is string => typeof taskID === "string" && taskID.toLowerCase() === pathKey),
      ).size > 1,
  )
  const duplicatePhases = [...new Set(phaseIDs.filter((phaseID, index) => phaseIDs.indexOf(phaseID) !== index))]
  const knownTaskIDs = new Set(taskIDs.filter((taskID): taskID is string => typeof taskID === "string"))
  const taskContractIssues = graph.tasks.flatMap((task, index) => {
    const raw = task as TaskGraphTask & { agent_type?: unknown; inputs?: unknown }
    const id = typeof raw.id === "string" && raw.id ? raw.id : `#${index + 1}`
    const issues: string[] = []
    if (typeof raw.type !== "string" || raw.type.trim() === "") {
      issues.push(
        raw.agent_type === undefined
          ? `任务 ${id}: 缺少非空 type（产物类型）`
          : `任务 ${id}: 缺少非空 type；agent_type 是 Agent 调度字段，不能代替任务产物类型`,
      )
    }
    if (raw.agent_type !== undefined) {
      issues.push(
        raw.agent_type === "reviewer"
          ? `任务 ${id}: 禁止在任务图中创建 reviewer 节点；审查由 coordinator 自动派发`
          : `任务 ${id}: 不支持字段 agent_type；general/explore 等角色只用于 task.subagent_type，不属于任务图`,
      )
    }
    if (typeof raw.title !== "string" || raw.title.trim() === "") {
      issues.push(`任务 ${id}: 缺少非空 title`)
    }
    if (raw.inputs !== undefined) {
      issues.push(`任务 ${id}: 不支持字段 inputs；任务依赖必须写 dependencies`)
    }
    if (raw.dependencies !== undefined && !Array.isArray(raw.dependencies)) {
      issues.push(`任务 ${id}: dependencies 必须是任务 ID 数组`)
    }
    if (
      Array.isArray(raw.dependencies) &&
      raw.dependencies.some(
        (dependency) =>
          (typeof dependency !== "string" || dependency.trim() === "") &&
          (!dependency ||
            typeof dependency !== "object" ||
            Array.isArray(dependency) ||
            typeof dependency.task_id !== "string" ||
            dependency.task_id.trim() === ""),
      )
    ) {
      issues.push(`任务 ${id}: dependencies 只能包含非空任务 ID 或带非空 task_id 的对象`)
    }
    if (raw.description !== undefined && typeof raw.description !== "string") {
      issues.push(`任务 ${id}: description 必须是字符串`)
    }
    if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
      issues.push(`任务 ${id}: prompt 必须是字符串`)
    }
    if (raw.domain_ref !== undefined && typeof raw.domain_ref !== "string") {
      issues.push(`任务 ${id}: domain_ref 必须是字符串`)
    }
    if (
      raw.acceptance_criteria !== undefined &&
      (!Array.isArray(raw.acceptance_criteria) ||
        raw.acceptance_criteria.some((criterion) => typeof criterion !== "string" || criterion.trim() === ""))
    ) {
      issues.push(`任务 ${id}: acceptance_criteria 必须是非空字符串数组`)
    }
    const constraints = (raw as { constraints?: unknown }).constraints
    if (constraints !== undefined && (!constraints || typeof constraints !== "object" || Array.isArray(constraints))) {
      issues.push(`任务 ${id}: constraints 必须是 JSON 对象`)
    }
    if (constraints && typeof constraints === "object" && !Array.isArray(constraints)) {
      const value = constraints as Record<string, unknown>
      if (value.context_inputs !== undefined) {
        if (!Array.isArray(value.context_inputs)) issues.push(`任务 ${id}: constraints.context_inputs 必须是相对项目路径数组`)
        else for (const input of value.context_inputs) {
          if (typeof input !== "string" || !input.trim() || unsafeOutputPath(input)) {
            issues.push(`任务 ${id}: 非法 constraints.context_inputs 路径`)
          }
        }
      }
      if (
        value.retry_budget !== undefined &&
        (typeof value.retry_budget !== "number" || !Number.isSafeInteger(value.retry_budget) || value.retry_budget < 0)
      ) {
        issues.push(`任务 ${id}: constraints.retry_budget 必须是非负安全整数`)
      }
      if (value.workdir !== undefined && (typeof value.workdir !== "string" || value.workdir.trim() === "")) {
        issues.push(`任务 ${id}: constraints.workdir 必须是非空字符串`)
      }
      if (
        value.verifiers !== undefined &&
        (!Array.isArray(value.verifiers) ||
          value.verifiers.some((verifier) => typeof verifier !== "string" || verifier.trim() === ""))
      ) {
        issues.push(`任务 ${id}: constraints.verifiers 必须是非空字符串数组`)
      }
      if (value.adopt_existing_outputs !== undefined && typeof value.adopt_existing_outputs !== "boolean") {
        issues.push(`任务 ${id}: constraints.adopt_existing_outputs 必须是布尔值`)
      }
    }
    return issues
  })
  // 悬空依赖在发布时即拒绝：引用不存在的任务 ID 只会在运行时表现为永久停滞（真实事故类别：漏边/错边）
  const danglingDependencies = graph.tasks.flatMap((task) =>
    (Array.isArray(task.dependencies) ? task.dependencies : [])
      .map((dep) => (typeof dep === "string" ? dep : dep?.task_id))
      .filter((dep): dep is string => typeof dep === "string" && !knownTaskIDs.has(dep))
      .map((dep) => `任务 ${(task as { id?: unknown }).id} 依赖不存在的任务: ${dep}`),
  )
  // 产出契约：必须声明（可为空数组）。缺声明 → 无法确定快照/回滚范围，也无法检测并发文件冲突。
  // 设为必填而非可选，是因为可选字段等于把"要不要声明"交给 architect 自觉——它已有多次漏写前科。
  const outputIssues = graph.tasks.flatMap((task) => {
    const id = (task as { id?: unknown }).id
    if (task.outputs === undefined) {
      return [`任务 ${id}: 缺少 outputs（必填；不产出项目文件请显式写 []）`]
    }
    if (!Array.isArray(task.outputs)) return [`任务 ${id}: outputs 必须是字符串数组`]
    return task.outputs.flatMap((out) => {
      if (typeof out !== "string" || out.trim() === "") return [`任务 ${id}: outputs 含空条目`]
      const reason = unsafeOutputPath(out)
      return reason ? [`任务 ${id}: 非法 outputs 路径「${out}」——${reason}`] : []
    })
  })
  const artifactIssues = graph.tasks.flatMap((task) => {
    if (task.artifact_outputs === undefined) return []
    if (!Array.isArray(task.artifact_outputs)) return [`任务 ${task.id}: artifact_outputs 必须是相对路径数组`]
    return task.artifact_outputs.flatMap((output) =>
      typeof output !== "string" || !output.trim() || unsafeOutputPath(output)
        ? [`任务 ${task.id}: 非法 artifact_outputs 路径（仅允许任务 deliverables 目录内文件）`] : [],
    )
  })
  return [
    ...taskContractIssues,
    ...danglingDependencies,
    ...outputIssues,
    ...artifactIssues,
    ...(graph.phases ?? []).flatMap((phase) =>
      phase.require_approval !== undefined && typeof phase.require_approval !== "boolean"
        ? [`阶段 ${phase.id}: require_approval 必须是布尔值`] : [],
    ),
    ...taskIDs
      .filter((taskID) => typeof taskID !== "string" || !isSafeTaskID(taskID))
      .map((taskID) => `非法任务 ID: ${taskID}（必须是安全的跨平台 ASCII 路径段）`),
    ...duplicateTasks.map((taskID) => `重复任务 ID: ${taskID}`),
    ...duplicateTaskPaths.map((taskID) => `任务 ID 路径冲突: ${taskID}（跨平台按大小写不敏感处理）`),
    // 带非法 verification_mode 的图禁止发布：入库后 tick 归一化会改变图内容，
    // 与发布哈希失配导致调度器永久停摆（真实事故：manual_review）
    ...graph.tasks
      .filter((task) => task.verification_mode !== undefined && !isValidVerificationMode(task.verification_mode))
      .map(
        (task) =>
          `任务 ${(task as { id?: unknown }).id}: verification_mode「${task.verification_mode}」不在五枚举内（${VERIFICATION_MODES.join("/")}；省略则按 human_judgment 兜底）`,
      ),
    // 同理：非法 review_mode 也在发布关拦下
    ...graph.tasks
      .filter(
        (task) =>
          task.review_mode !== undefined &&
          task.review_mode !== "gates_only" &&
          task.review_mode !== "light" &&
          task.review_mode !== "full",
      )
      .map(
        (task) =>
          `任务 ${(task as { id?: unknown }).id}: review_mode「${task.review_mode}」非法（只能是 gates_only / light / full；省略则按 light）`,
      ),
    ...phaseIDs
      .filter((phaseID) => typeof phaseID !== "number" || !Number.isSafeInteger(phaseID) || phaseID < 0)
      .map((phaseID) => `非法阶段 ID: ${phaseID}（必须是非负安全整数）`),
    ...duplicatePhases.map((phaseID) => `重复阶段 ID: ${phaseID}`),
  ]
}

/**
 * 新图/新 revision 的严格发布校验。存量图和 tick 继续走 validateTaskGraph，避免新契约
 * 让已落库、仍在执行的旧图突然停止调度。
 */
export function validateTaskGraphForPublish(graph: TaskGraph, projectDirectory?: string): string[] {
  const graphIssues = validateTaskGraph(graph, projectDirectory)
  if (graphIssues.length > 0) return graphIssues
  const taskMap = new Map(graph.tasks.map((task) => [task.id, task]))
  const dependencyCycles = taskDependencyCycles(graph)
  const dispatchCollisions = (graph.phases ?? []).flatMap((phase) =>
    taskMap.has(`phase-${phase.id}`) ? [`任务 phase-${phase.id}: ID 与阶段 ${phase.id} 的派发标识冲突`] : [],
  )
  const acceptanceDependencyIssues = graph.tasks.flatMap((task) => {
    const references = new Set(
      (task.acceptance_criteria ?? [])
        .flatMap((criterion) => criterion.match(/[A-Za-z0-9][A-Za-z0-9._-]*/g) ?? [])
        .filter((taskID) => taskID !== task.id && taskMap.has(taskID)),
    )
    return [...references].flatMap((taskID) =>
      taskGraphDependsOn(taskMap, task.id, taskID)
        ? []
        : [
            `任务 ${task.id}: acceptance_criteria 引用了未通过 dependencies 依赖的任务 ${taskID}；请补 dependencies 或移除跨任务验收条件`,
          ],
    )
  })
  const workdirIssues = graph.tasks.flatMap((task) => {
    const id = (task as { id?: unknown }).id
    const raw = (task.constraints as { workdir?: unknown } | undefined)?.workdir
    const reason = unsafeWorkdirPath(raw)
    if (reason) return [`任务 ${id}: 非法 constraints.workdir「${String(raw)}」——${reason}`]
    const workdir = effectiveTaskWorkdir(task)
    return (task.outputs ?? []).flatMap((output) =>
      typeof output === "string" && unsafeOutputPath(output) === undefined && !outputWithinWorkdir(output, workdir)
        ? [`任务 ${id}: outputs「${output}」不在 workdir「${workdir}」内`]
        : [],
    )
  })
  const verifierIssues = graph.tasks.flatMap((task) => {
    if (task.verification_mode !== "executable_check") return []
    const verifiers = (task.constraints as { verifiers?: unknown } | undefined)?.verifiers
    if (!Array.isArray(verifiers) || verifiers.length === 0) {
      return [`任务 ${task.id}: executable_check 必须声明非空 constraints.verifiers`]
    }
    if (verifiers.some((verifier) => typeof verifier !== "string" || verifier.trim() === "")) {
      return [`任务 ${task.id}: constraints.verifiers 必须全部是非空字符串`]
    }
    return []
  })
  const promptPathIssues = projectDirectory
    ? graph.tasks.flatMap((task) => validatePromptPaths(task, projectDirectory, effectiveTaskWorkdir(task)))
    : []
  return [
    ...dependencyCycles,
    ...dispatchCollisions,
    ...acceptanceDependencyIssues,
    ...workdirIssues,
    ...verifierIssues,
    ...promptPathIssues,
  ]
}

function taskDependencyCycles(graph: TaskGraph): string[] {
  const remaining = new Map(graph.tasks.map((task) => [task.id, task.dependencies?.length ?? 0]))
  const dependents = new Map<string, string[]>()
  graph.tasks.forEach((task) =>
    task.dependencies?.forEach((dependency) => {
      const id = typeof dependency === "string" ? dependency : dependency.task_id
      const tasks = dependents.get(id)
      if (tasks) tasks.push(task.id)
      if (!tasks) dependents.set(id, [task.id])
    }),
  )
  const ready = [...remaining].filter(([, count]) => count === 0).map(([id]) => id)
  // The queue grows during iteration; each dependency edge is visited once.
  for (const id of ready) {
    dependents.get(id)?.forEach((dependent) => {
      const count = remaining.get(dependent)! - 1
      remaining.set(dependent, count)
      if (count === 0) ready.push(dependent)
    })
  }
  return [...remaining]
    .filter(([, count]) => count > 0)
    .map(([id]) => `任务 ${id}: dependencies 依赖链存在循环`)
}

function taskGraphDependsOn(
  taskMap: Map<string, TaskGraphTask>,
  taskID: string,
  dependencyID: string,
  seen = new Set<string>(),
): boolean {
  if (seen.has(taskID)) return false
  const task = taskMap.get(taskID)
  if (!task) return false
  const dependencies = (task.dependencies ?? []).map((dependency) =>
    typeof dependency === "string" ? dependency : dependency.task_id,
  )
  if (dependencies.includes(dependencyID)) return true
  seen.add(taskID)
  return dependencies.some((candidate) => taskGraphDependsOn(taskMap, candidate, dependencyID, seen))
}

function validateManifestOutputContract(execution: CoordinatorExecution, graph: TaskGraph): string[] {
  const manifestPath = path.join(execution.directory, "plan", "manifest.json")
  if (!fs.existsSync(manifestPath)) return []
  const manifest = readPlanningManifest(manifestPath)
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["plan/manifest.json 必须是 JSON 对象"]
  }
  const schemaVersion = (manifest as { schema_version?: unknown }).schema_version
  if (schemaVersion === 1) return []
  if (schemaVersion !== 2) {
    return [
      `plan/manifest.json 的 schema_version「${String(schemaVersion)}」不受支持（旧合同为 1，新路径合同必须为 2）`,
    ]
  }
  const rawDeliverables = (manifest as { deliverables?: unknown }).deliverables
  if (!Array.isArray(rawDeliverables) || rawDeliverables.length === 0) {
    return ["schema_version 2 的 plan/manifest.json 必须声明非空 deliverables"]
  }
  const project = canonicalContractAbsolutePath(execution.project_directory)
  if (!project) return [`execution 项目根不是绝对路径：${execution.project_directory}`]
  const deliverableIssues = rawDeliverables.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [`Manifest deliverables #${index + 1} 必须是包含 path 的对象`]
    }
    const rawPath = (entry as { path?: unknown }).path
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      return [`Manifest deliverables #${index + 1} 的 path 必须是非空绝对路径`]
    }
    const absolute = canonicalContractAbsolutePath(rawPath)
    if (!absolute) return [`Manifest deliverable「${rawPath}」必须是绝对路径`]
    if (!canonicalPathContains(project, absolute)) {
      return [`Manifest deliverable「${rawPath}」不在 execution 项目根「${execution.project_directory}」内`]
    }
    return []
  })
  if (deliverableIssues.length > 0) return deliverableIssues
  const deliverables = rawDeliverables.map((entry) => {
    const rawPath = (entry as { path: string }).path.trim()
    return {
      path: rawPath,
      absolute: canonicalContractAbsolutePath(rawPath)!,
      directory: /[\\/]$/.test(rawPath),
    }
  })
  return graph.tasks.flatMap((task) =>
    (task.outputs ?? []).flatMap((output) => {
      const outputDirectory = /[\\/]$/.test(output.trim())
      const absolute = canonicalContractAbsolutePath(
        resolveProjectPath(execution.project_directory, output.replaceAll("\\", "/")),
      )!
      const matched = deliverables.some((deliverable) => {
        if (!deliverable.directory) return !outputDirectory && absolute === deliverable.absolute
        if (absolute === deliverable.absolute) return outputDirectory
        return canonicalPathContains(deliverable.absolute, absolute)
      })
      if (matched) return []
      const filePrefix = deliverables.find(
        (deliverable) => !deliverable.directory && canonicalPathContains(deliverable.absolute, absolute),
      )
      if (filePrefix) {
        return [
          `任务 ${task.id}: outputs「${output}」位于 Manifest deliverable「${filePrefix.path}」之下，但该 deliverable 因缺少尾部 / 被识别为文件；若它是目录，请在 Manifest 路径末尾补 /`,
        ]
      }
      return [`任务 ${task.id}: outputs「${output}」不在 Manifest deliverables 声明的路径范围内`]
    }),
  )
}

function readPlanningManifest(manifestPath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8"))
  } catch {
    throw new Error(`plan/manifest.json 存在但无法解析：${manifestPath}`)
  }
}

function canonicalContractAbsolutePath(value: string) {
  const raw = value.trim()
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\")) {
    return path.win32.resolve(raw).replaceAll("\\", "/").toLowerCase()
  }
  if (raw.startsWith("/")) return path.posix.resolve(raw.replaceAll("\\", "/"))
  return undefined
}

function canonicalPathContains(parent: string, target: string) {
  if (parent === target) return true
  return target.startsWith(parent.endsWith("/") ? parent : `${parent}/`)
}

/** 规范化后的任务工作目录；兼容旧图时省略字段等价于项目根，但不回写任务图。 */
export function effectiveTaskWorkdir(task: Pick<TaskGraphTask, "constraints">): string {
  const value = task.constraints?.workdir
  if (typeof value !== "string") return "."
  const raw = value.trim()
  if (!raw || raw === ".") return "."
  const normalized = raw
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")
  return normalized || "."
}

function validatePromptPaths(task: TaskGraphTask, projectDirectory: string, workdir: string): string[] {
  const texts = [task.description, task.prompt, ...(task.constraints?.verifiers ?? [])].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  if (texts.length === 0) return []
  const issues: string[] = []
  const project = canonicalAbsolutePath(projectDirectory)
  const expectedWorkdir = canonicalAbsolutePath(resolveProjectPath(projectDirectory, workdir))
  for (const text of texts) {
    const roots = text.matchAll(
      /(?:直接操作|项目根目录|项目根)\s*(?:是|为|[:：])?\s*[`"'（(]*((?:[A-Za-z]:[\\/]|\/)[^\s，。；;`"'）)]+)/g,
    )
    for (const match of roots) {
      const claimed = match[1]
      if (claimed && canonicalAbsolutePath(claimed) !== project) {
        issues.push(
          `任务 ${task.id}: 文本声明的项目根「${claimed}」与 execution 项目根「${projectDirectory}」不一致；outputs 始终相对 execution 项目根`,
        )
      }
    }
    const workdirs = text.matchAll(
      /(?:工作目录)\s*(?:是|为|[:：])?\s*[`"'（(]*((?:[A-Za-z]:[\\/]|\/)[^\s，。；;`"'）)]+)/g,
    )
    for (const match of workdirs) {
      const claimed = match[1]
      if (claimed && canonicalAbsolutePath(claimed) !== expectedWorkdir) {
        issues.push(`任务 ${task.id}: 文本声明的工作目录「${claimed}」与 workdir「${workdir}」不一致`)
      }
    }
    const changes = text.matchAll(/(?:^|[;&|\r\n])\s*cd\s+(?:\/d\s+)?["']?([^&|;\r\n"']+)/gi)
    for (const match of changes) {
      const claimed = match[1]?.trim().replace(/[。.，,]+$/, "")
      if (!claimed || /[$`*?]/.test(claimed)) continue
      const resolved = canonicalAbsolutePath(
        /^[A-Za-z]:[\\/]|^\//.test(claimed) ? claimed : resolveProjectPath(expectedWorkdir, claimed),
      )
      if (resolved !== expectedWorkdir) {
        issues.push(
          `任务 ${task.id}: cd「${claimed}」会离开 workdir「${workdir}」；请用 constraints.workdir 声明工作目录`,
        )
      }
    }

    const absolutePaths = text.match(/(?:[A-Za-z]:[\\/]|\/)[^\s，。；;`"'）)]+/g) ?? []
    for (const output of task.outputs ?? []) {
      const suffix = output.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase()
      if (!suffix) continue
      const expected = canonicalAbsolutePath(resolveProjectPath(projectDirectory, output))
      for (const absolute of absolutePaths) {
        const candidate = canonicalAbsolutePath(absolute)
        if (candidate !== expected && candidate.endsWith(`/${suffix}`)) {
          issues.push(
            `任务 ${task.id}: 文本中产物路径「${absolute}」与 outputs「${output}」解析结果「${resolveProjectPath(projectDirectory, output)}」不一致`,
          )
        }
      }
    }
  }
  return [...new Set(issues)]
}

function canonicalAbsolutePath(value: string) {
  if (/^[A-Za-z]:[\\/]/.test(value)) return path.win32.resolve(value).replaceAll("\\", "/").toLowerCase()
  if (value.startsWith("/")) return path.posix.resolve(value)
  return path.resolve(value).replaceAll("\\", "/")
}

function resolveProjectPath(projectDirectory: string, relative: string) {
  if (/^[A-Za-z]:[\\/]/.test(projectDirectory)) return path.win32.resolve(projectDirectory, relative)
  if (projectDirectory.startsWith("/")) return path.posix.resolve(projectDirectory, relative)
  return path.resolve(projectDirectory, relative)
}

/** 产出路径必须是项目内的相对路径；返回不合法的原因，合法返回 undefined。 */
function unsafeOutputPath(out: string): string | undefined {
  const normalized = out.replaceAll("\\", "/")
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return "必须是相对项目根的路径，不能是绝对路径"
  const segments = normalized.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.length === 0) return "路径为空"
  if (segments.includes("..")) return "不能包含 .. （禁止逃出项目根）"
  if (segments[0] === ".stodex") return "不能指向 .stodex（那是执行实例的内部目录）"
  return undefined
}

function isSafeTaskID(taskID: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskID) || taskID.endsWith(".")) return false
  return !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(taskID)
}

/** 任务图整体的规范化哈希（与发布/完整性校验同一算法）。 */
export function taskGraphHash(graph: TaskGraph): string {
  return createHash("sha256").update(canonicalJson(graph)).digest("hex")
}

/** 任务静态规格指纹：只覆盖影响生产/审查语义的字段，运行字段与未知扩展字段不参与。 */
export function taskSpecHash(task: TaskGraphTask): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        id: task.id,
        type: task.type,
        title: task.title,
        description: task.description,
        prompt: task.prompt,
        phase: task.phase,
        dependencies: task.dependencies,
        verification_mode: task.verification_mode,
        // 审查深度同属规格：升档（light→full）意味着现有产物需要更强的核验 → 触发复审
        review_mode: task.review_mode,
        domain_ref: task.domain_ref,
        acceptance_criteria: task.acceptance_criteria,
        // outputs 属于任务规格：改了产出契约要触发复审
        outputs: task.outputs,
        ...(task.artifact_outputs === undefined ? {} : { artifact_outputs: task.artifact_outputs }),
        constraints: task.constraints,
      }),
    )
    .digest("hex")
}

export function runtimeGraphConflicts(graph: TaskGraph, runtime: TaskRuntimeFile): string[] {
  const taskIDs = new Set(graph.tasks.map((task) => task.id))
  return Object.entries(runtime.tasks)
    .filter(
      ([taskID, task]) => !taskIDs.has(taskID) && task.state.kind !== "waiting" && task.state.kind !== "cancelled",
    )
    .map(([taskID, task]) => `运行中的任务 ${taskID} 已从静态任务图删除（state=${task.state.kind}）`)
}

export function writeTaskRuntime(
  execution: CoordinatorExecution,
  runtime: TaskRuntimeFile,
  lease?: CoordinatorLease,
  mutation?: CoordinatorRuntimeMutation,
): void {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      if (lease) assertCoordinatorLease(database, execution, lease)
      writeRuntime(database, execution, runtime)
      persistMutation(database, execution, mutation)
    }),
  )
}

export function stripLegacyRuntime(graph: TaskGraph): string[] {
  const fixes: string[] = []
  graph.tasks.forEach((task) => {
    const hadRuntime =
      task.status !== undefined ||
      task.retry_count !== undefined ||
      task.review_invalid_count !== undefined ||
      task.dispatch_recovery_count !== undefined ||
      task.clarification !== undefined ||
      task.blocked_reason !== undefined ||
      task.active_dispatch !== undefined ||
      task.dispatch_seq !== undefined
    if (!hadRuntime) return
    task.status = undefined
    task.retry_count = undefined
    task.review_invalid_count = undefined
    task.dispatch_recovery_count = undefined
    task.clarification = undefined
    task.blocked_reason = undefined
    task.active_dispatch = undefined
    task.dispatch_seq = undefined
    fixes.push(`${task.id}: 运行字段已迁移至 coordinator.sqlite`)
  })
  graph.phases?.forEach((phase) => {
    phase.milestone_review_count = undefined
    phase.milestone_satisfied = undefined
    phase.active_dispatch = undefined
  })
  graph.architect_dispatch_total = undefined
  return fixes
}

export function taskPublicStatus(task: TaskRuntime): PublicTaskStatus {
  if (task.state.kind === "waiting") return "pending"
  if (task.state.kind.startsWith("worker_")) return "running"
  if (task.state.kind === "review_ready" || task.state.kind.startsWith("reviewer_")) return "pending_review"
  if (task.state.kind === "completed") return "completed"
  if (task.state.kind === "cancelled") return "cancelled"
  return "blocked"
}

export function taskDispatch(task: TaskRuntime): DispatchView | undefined {
  return dispatchFromState(task.state)
}

export function phaseDispatch(phase: PhaseRuntime): DispatchView | undefined {
  return dispatchFromState(phase.state)
}

export function taskBlockedReason(task: TaskRuntime) {
  if (task.state.kind === "blocked") return task.state.reason
}

/** 去 attempt 化后产物身份固定为每任务一份；DB 的 revision 列退化为这个常量。 */
export const ARTIFACT_REVISION = "current"

export function taskArtifactRevision(task: TaskRuntime) {
  return task.artifact_revision
}

export function observeTaskDispatch(task: TaskRuntime, jobID: string, startedAt: number) {
  const state = task.state
  if (state.kind === "worker_issued" || state.kind === "reviewer_issued") {
    setTaskState(task, {
      kind: state.kind === "worker_issued" ? "worker_running" : "reviewer_running",
      key: state.key,
      issued_at: state.issued_at,
      job_id: jobID,
      claimed_at: startedAt,
      started_at: startedAt,
    })
    return
  }
  if (state.kind === "worker_claimed" || state.kind === "reviewer_claimed") {
    if (state.job_id !== jobID) throw new Error(`Dispatch ${state.key} belongs to another job`)
    setTaskState(task, {
      kind: state.kind === "worker_claimed" ? "worker_running" : "reviewer_running",
      key: state.key,
      issued_at: state.issued_at,
      job_id: state.job_id,
      claimed_at: state.claimed_at,
      started_at: startedAt,
    })
    return
  }
  if ((state.kind === "worker_running" || state.kind === "reviewer_running") && state.job_id !== jobID) {
    throw new Error(`Dispatch ${state.key} belongs to another job`)
  }
}

export function observePhaseDispatch(phase: PhaseRuntime, jobID: string, startedAt: number) {
  const state = phase.state
  if (state.kind === "architect_issued") {
    setPhaseState(phase, {
      kind: "architect_running",
      key: state.key,
      issued_at: state.issued_at,
      job_id: jobID,
      claimed_at: startedAt,
      started_at: startedAt,
    })
    return
  }
  if (state.kind === "architect_claimed") {
    if (state.job_id !== jobID) throw new Error(`Dispatch ${state.key} belongs to another job`)
    setPhaseState(phase, {
      kind: "architect_running",
      key: state.key,
      issued_at: state.issued_at,
      job_id: state.job_id,
      claimed_at: state.claimed_at,
      started_at: startedAt,
    })
    return
  }
  if (state.kind === "architect_running" && state.job_id !== jobID) {
    throw new Error(`Dispatch ${state.key} belongs to another job`)
  }
}

export function setTaskWaiting(task: TaskRuntime) {
  assertTaskTransition(task, task.state.kind !== "completed" && task.state.kind !== "cancelled", "waiting")
  setTaskState(task, { kind: "waiting" })
}

export function setTaskCancelled(task: TaskRuntime, reason: string) {
  // completed 有正式产物和下游依赖，禁止直接取消；需要作废走"蓝图替代任务"或后续的产物失效机制
  assertTaskTransition(task, task.state.kind !== "completed", "cancelled")
  if (task.state.kind === "cancelled") return
  setTaskState(task, { kind: "cancelled", reason: reason.slice(0, 500), cancelled_at: Date.now() })
}

export function commitTaskArtifact(task: TaskRuntime, jobID: string) {
  assertTaskTransition(task, task.state.kind === "worker_running", "review_ready")
  if (task.state.kind !== "worker_running" || task.state.job_id !== jobID) {
    throw new Error("Worker artifact commit does not match the active job")
  }
  task.artifact_committed_at = Date.now()
  task.artifact_job_id = jobID
  setTaskState(task, { kind: "review_ready" })
}

export function setTaskCompleted(task: TaskRuntime) {
  assertTaskTransition(task, task.state.kind === "reviewer_running", "completed")
  setTaskState(task, { kind: "completed", completed_at: Date.now() })
}

/**
 * gates_only 审查档的完成转换：产物过全部机械门禁后直接完成，不派 reviewer。
 * 唯一入口是 tick 的分级审查决策（前置：任务显式声明 gates_only、无质量失败史、
 * 且运行时工具调用记录存在）。其余档位必须走 reviewer_running → completed。
 */
export function setTaskGatesOnlyCompleted(task: TaskRuntime) {
  assertTaskTransition(task, task.state.kind === "review_ready", "completed")
  setTaskState(task, { kind: "completed", completed_at: Date.now() })
}

/** 精确审查缓存从 review_ready 直接复用既有 PASS，不伪造 reviewer_running。 */
export function setTaskCachedReviewPassed(task: TaskRuntime) {
  assertTaskTransition(task, task.state.kind === "review_ready", "completed")
  setTaskState(task, { kind: "completed", completed_at: Date.now() })
}

export function setTaskBlocked(task: TaskRuntime, reason: string, code?: Exclude<TaskBlockCode, "invalid_spec">) {
  assertTaskTransition(task, task.state.kind !== "completed" && task.state.kind !== "cancelled", "blocked")
  setTaskState(task, { kind: "blocked", reason, ...(code ? { code } : {}) })
}

export function issueTaskDispatch(executionID: string, taskID: string, task: TaskRuntime, role: "worker" | "reviewer") {
  const workerAllowed =
    task.state.kind === "waiting" || task.state.kind.startsWith("worker_") || task.state.kind === "reviewer_running"
  const reviewerAllowed = task.state.kind === "review_ready" || task.state.kind.startsWith("reviewer_")
  assertTaskTransition(task, role === "worker" ? workerAllowed : reviewerAllowed, `${role}_issued`)
  if (role === "worker") {
    // 去 attempt 化：不再按次编号。产物身份固定为每任务一份（"current"），返工就地覆盖。
    // 仅重置"本次是否已提交"标记，供 reviewer 门禁判断。
    task.artifact_revision = ARTIFACT_REVISION
    task.artifact_committed_at = undefined
    task.artifact_job_id = undefined
  }
  if (role === "reviewer" && task.artifact_committed_at === undefined) {
    throw new Error(`Task ${taskID} has no committed artifact for review`)
  }
  task.dispatch_seq++
  const key = `${executionID}/${taskID}#${task.dispatch_seq}`
  setTaskState(
    task,
    role === "worker"
      ? { kind: "worker_issued", key, issued_at: Date.now() }
      : { kind: "reviewer_issued", key, issued_at: Date.now() },
  )
  return key
}

export function issuePhaseDispatch(executionID: string, phaseID: number, phase: PhaseRuntime) {
  if (phase.state.kind !== "waiting") {
    throw new Error(`Invalid phase transition: ${phase.state.kind} -> architect_issued`)
  }
  phase.review_count++
  delete phase.review_report
  delete phase.review_verdict
  const key = `${executionID}/phase-${phaseID}#${phase.review_count}`
  setPhaseState(phase, { kind: "architect_issued", key, issued_at: Date.now() })
  return key
}

export function setPhaseSatisfied(phase: PhaseRuntime, verdict: PhaseRuntime["review_verdict"] = "UNKNOWN") {
  if (phase.state.kind !== "architect_running") {
    throw new Error(`Invalid phase transition: ${phase.state.kind} -> satisfied`)
  }
  phase.review_verdict = verdict
  setPhaseState(phase, { kind: "satisfied", completed_at: Date.now() })
}

/** 里程碑审查判定不通过 → 阶段进入 failed，屏障不放行更高阶段，等人工处置。 */
export function setPhaseFailed(phase: PhaseRuntime, report: string) {
  if (phase.state.kind !== "architect_running") {
    throw new Error(`Invalid phase transition: ${phase.state.kind} -> failed`)
  }
  setPhaseState(phase, { kind: "failed", report: report.slice(0, 2000), failed_at: Date.now() })
}

export function clearPhaseDispatch(phase: PhaseRuntime) {
  if (phase.state.kind === "satisfied") throw new Error("Invalid phase transition: satisfied -> waiting")
  // failed 是需人工处置的稳定态：不能被例行的凭据清理悄悄抹成 waiting 重新走一遍，
  // 否则"审查判过不通过"这件事会被自动重试掩盖掉。复位只能靠重新发布蓝图。
  if (phase.state.kind === "failed") return
  setPhaseState(phase, { kind: "waiting" })
}

/** 重新发布蓝图时复位失败阶段：架构师给出修复任务后，该阶段应重新接受审查。 */
export function resetFailedPhase(phase: PhaseRuntime) {
  if (phase.state.kind !== "failed") return false
  setPhaseState(phase, { kind: "waiting" })
  return true
}

export function claimCoordinatorDispatch(
  projectDir: string,
  key: string,
  expectedRole: DispatchRole,
  jobID: string,
): ClaimDispatchResult {
  const execution = executionFromDispatch(projectDir, key)
  if (!execution) return { ok: false, reason: `dispatch ${key} has no valid coordinator execution` }
  const graph = readTaskGraph(execution)
  if (!graph) return { ok: false, reason: "task-graph.json is missing or invalid" }
  return mutateRuntime(execution, graph, (runtime, database) => {
    // 原子派发栅栏：claim 事务内重读执行状态与 epoch，非 active 或跨 epoch 的旧凭据一律拒领
    const control = readControlRow(database, execution.id)
    if (!control || control.status !== "active") {
      return {
        ok: false,
        reason: `execution ${execution.id} is ${control?.status ?? "missing"}; dispatch claims are fenced`,
      }
    }
    const issued = database
      .statement("SELECT control_epoch FROM coordinator_dispatch WHERE key = ?")
      .get<{ control_epoch: number }>(key)
    if (issued && issued.control_epoch !== control.control_epoch) {
      return {
        ok: false,
        reason: `dispatch ${key} was issued under control epoch ${issued.control_epoch}; current epoch is ${control.control_epoch}`,
      }
    }
    const taskEntry = Object.entries(runtime.tasks).find((entry) => taskDispatch(entry[1])?.key === key)
    const phaseEntry = Object.entries(runtime.phases).find((entry) => phaseDispatch(entry[1])?.key === key)
    const dispatch = taskEntry ? taskDispatch(taskEntry[1]) : phaseEntry ? phaseDispatch(phaseEntry[1]) : undefined
    if (!dispatch) return { ok: false, reason: `dispatch ${key} is stale or no longer active` }
    if (dispatch.role !== expectedRole) {
      return { ok: false, reason: `dispatch ${key} belongs to ${dispatch.role}, not ${expectedRole}` }
    }
    if ((dispatch.state === "claimed" || dispatch.state === "started") && dispatch.job_id !== jobID) {
      return { ok: false, reason: `dispatch ${key} was already claimed by another job` }
    }
    const storedAction = database
      .statement("SELECT workdir, spec_hash FROM coordinator_dispatch_action WHERE dispatch_key = ?")
      .get<{ workdir: string; spec_hash: string | null }>(key)
    // v11 之前已落库的在途 dispatch 没有 action 快照。发布栅栏禁止修改在途任务规格，
    // 因此只在这个遗留分支从当前受保护图补兼容值；v11 新派发始终读取不可变 action 行。
    const graphTask = taskEntry ? graph.tasks.find((task) => task.id === taskEntry[0]) : undefined
    const action =
      storedAction ??
      ({
        workdir: graphTask ? effectiveTaskWorkdir(graphTask) : ".",
        spec_hash: graphTask ? taskSpecHash(graphTask) : null,
      } satisfies { workdir: string; spec_hash: string | null })
    const workdirError = unsafeWorkdirPath(action.workdir)
    if (workdirError) return { ok: false, reason: `dispatch ${key} has invalid workdir: ${workdirError}` }
    if (taskEntry) claimTask(taskEntry[1], jobID)
    if (phaseEntry) claimPhase(phaseEntry[1], jobID)
    return {
      ok: true,
      execution_id: execution.id,
      execution_directory: execution.directory,
      task_id: taskEntry?.[0] ?? `phase-${phaseEntry?.[0]}`,
      role: dispatch.role,
      dispatch_key: key,
      workdir: effectiveTaskWorkdir({ constraints: { workdir: action.workdir } }),
      ...(action.spec_hash ? { spec_hash: action.spec_hash } : {}),
      ...(taskEntry?.[1].artifact_revision ? { artifact_revision: taskEntry[1].artifact_revision } : {}),
    }
  })
}

export function confirmCoordinatorDispatch(projectDir: string, key: string, jobID: string): boolean {
  const execution = executionFromDispatch(projectDir, key)
  if (!execution) return false
  const graph = readTaskGraph(execution)
  if (!graph) return false
  return mutateRuntime(execution, graph, (runtime, database) => {
    // 终局栅栏：执行进入 cancelling/cancelled 后拒绝确认启动；pausing 允许（已领取的在途工作可收尾）
    const control = readControlRow(database, execution.id)
    if (!control || control.status === "cancelling" || control.status === "cancelled") return false
    const task = Object.values(runtime.tasks).find((item) => taskDispatch(item)?.key === key)
    const phase = Object.values(runtime.phases).find((item) => phaseDispatch(item)?.key === key)
    return task ? startTask(task, jobID) : phase ? startPhase(phase, jobID) : false
  })
}

export function releaseCoordinatorDispatch(projectDir: string, key: string, jobID: string): boolean {
  const execution = executionFromDispatch(projectDir, key)
  if (!execution) return false
  const graph = readTaskGraph(execution)
  if (!graph) return false
  return mutateRuntime(execution, graph, (runtime) => {
    const task = Object.values(runtime.tasks).find((item) => taskDispatch(item)?.key === key)
    const phase = Object.values(runtime.phases).find((item) => phaseDispatch(item)?.key === key)
    return task ? releaseTask(task, jobID) : phase ? releasePhase(phase, jobID) : false
  })
}

/** Decode an existing snapshot without initializing, migrating, or writing runtime state. */
export function readRuntimeFile(
  database: CoordinatorDatabase,
  execution: Pick<CoordinatorExecution, "id">,
): TaskRuntimeFile | null {
  const metadata = database
    .statement(
      "SELECT revision, architect_dispatch_total, graph_revision, graph_hash " +
        "FROM coordinator_runtime_meta WHERE execution_id = ?",
    )
    .get<{
      revision: number
      architect_dispatch_total: number
      graph_revision: number
      graph_hash: string | null
    }>(execution.id)
  if (metadata) {
    const tasks = runtimeTasks(
      Object.fromEntries(
        database
          .statement("SELECT task_id, data FROM coordinator_task_runtime WHERE execution_id = ?")
          .all<{ task_id: string; data: string }>(execution.id)
          .map((row) => [row.task_id, JSON.parse(row.data) as TaskRuntime]),
      ),
    )
    const phases = Object.fromEntries(
      database
        .statement("SELECT phase_id, data FROM coordinator_phase_runtime WHERE execution_id = ?")
        .all<{ phase_id: string; data: string }>(execution.id)
        .map((row) => [row.phase_id, JSON.parse(row.data) as PhaseRuntime]),
    )
    return {
      version: 1,
      revision: metadata.revision,
      graph_revision: metadata.graph_revision,
      ...(metadata.graph_hash ? { graph_hash: metadata.graph_hash } : {}),
      tasks,
      phases,
      architect_dispatch_total: metadata.architect_dispatch_total,
    }
  }
  const stored = database
    .statement("SELECT revision, data FROM coordinator_runtime WHERE execution_id = ?")
    .get<{ revision: number; data: string }>(execution.id)
  if (stored) {
    const runtime = JSON.parse(stored.data) as TaskRuntimeFile
    if (runtime.version !== 1 || !runtime.tasks || !runtime.phases) return null
    runtime.tasks = runtimeTasks(runtime.tasks)
    runtime.revision = stored.revision
    runtime.graph_revision ??= 0
    return runtime
  }
  return null
}

function readLegacyRuntime(execution: CoordinatorExecution): TaskRuntimeFile | null {
  if (!execution.legacy) return null
  try {
    const runtime = JSON.parse(
      fs.readFileSync(
        path.join(execution.project_directory, ".stodex", "local", "state", "task-runtime.json"),
        "utf-8",
      ),
    ) as TaskRuntimeFile
    if (runtime.version !== 1 || !runtime.tasks || !runtime.phases) return null
    runtime.tasks = runtimeTasks(runtime.tasks)
    runtime.graph_revision ??= 0
    return runtime
  } catch {
    return null
  }
}

function migrateRuntime(graph: TaskGraph, execution?: CoordinatorExecution): TaskRuntimeFile {
  return {
    version: 1,
    revision: 0,
    graph_revision: execution?.graph_revision ?? 0,
    ...(execution?.graph_hash ? { graph_hash: execution.graph_hash } : {}),
    tasks: runtimeTasks(Object.fromEntries(graph.tasks.map((task) => [task.id, migrateTask(task)]))),
    phases: Object.fromEntries((graph.phases ?? []).map((phase) => [String(phase.id), migratePhase(phase)])),
    architect_dispatch_total: graph.architect_dispatch_total ?? 0,
  }
}

function runtimeTasks(tasks: Record<string, TaskRuntime>) {
  // Task IDs are literal keys; inherited Object properties are never tasks.
  Object.setPrototypeOf(tasks, null)
  return tasks
}

function upgradeRemovedApprovalState(runtime: TaskRuntimeFile) {
  return Object.values(runtime.tasks)
    .map((task) => {
      const state = task.state as TaskRuntime["state"] | { kind: "awaiting_human_approval"; since?: unknown }
      if (state.kind !== "awaiting_human_approval") return false
      task.state = {
        kind: "completed",
        completed_at: typeof state.since === "number" && Number.isFinite(state.since) ? state.since : Date.now(),
      }
      task.revision++
      return true
    })
    .some(Boolean)
}

function migrateTask(task: TaskGraphTask): TaskRuntime {
  return {
    state: migrateTaskState(task),
    revision: 0,
    dispatch_seq: task.dispatch_seq ?? dispatchSequence(task.active_dispatch?.key),
    retry_count: task.retry_count ?? 0,
    review_failure_count: 0,
    review_invalid_count: task.review_invalid_count ?? 0,
    dispatch_recovery_count: task.dispatch_recovery_count ?? 0,
    ...(task.status && task.status !== "pending" && task.status !== "failed"
      ? { artifact_revision: "legacy", artifact_committed_at: 0, artifact_job_id: "legacy" }
      : task.active_dispatch
        ? { artifact_revision: "legacy", artifact_committed_at: 0, artifact_job_id: "legacy" }
        : {}),
    ...(task.clarification ? { clarification: task.clarification } : {}),
  }
}

function migrateTaskState(task: TaskGraphTask): TaskState {
  if (task.status === "completed") return { kind: "completed", completed_at: Date.now() }
  if (task.status === "cancelled")
    return { kind: "cancelled", reason: task.blocked_reason ?? "已取消的历史任务", cancelled_at: Date.now() }
  if (task.status === "blocked") return { kind: "blocked", reason: task.blocked_reason ?? "未记录阻塞原因" }
  if (task.active_dispatch) {
    const role = task.active_dispatch.role ?? (task.status === "pending_review" ? "reviewer" : "worker")
    if (role === "worker") return migrateDispatch("worker", task.active_dispatch)
    if (role === "reviewer") return migrateDispatch("reviewer", task.active_dispatch)
  }
  if (task.status === "pending_review") return { kind: "review_ready" }
  return { kind: "waiting" }
}

function migratePhase(phase: NonNullable<TaskGraph["phases"]>[number]): PhaseRuntime {
  return {
    state: phase.milestone_satisfied
      ? { kind: "satisfied", completed_at: Date.now() }
      : phase.active_dispatch
        ? migrateDispatch("architect", phase.active_dispatch)
        : { kind: "waiting" },
    revision: 0,
    review_count: phase.milestone_review_count ?? dispatchSequence(phase.active_dispatch?.key),
  }
}

function migrateDispatch(role: "worker", dispatch: LegacyDispatchRecord): TaskState
function migrateDispatch(role: "reviewer", dispatch: LegacyDispatchRecord): TaskState
function migrateDispatch(role: "architect", dispatch: LegacyDispatchRecord): PhaseState
function migrateDispatch(role: DispatchRole, dispatch: LegacyDispatchRecord): TaskState | PhaseState {
  const prefix = role === "reviewer" ? "reviewer" : role
  if (dispatch.state === "started" && dispatch.job_id) {
    return {
      kind: `${prefix}_running` as "worker_running",
      key: dispatch.key,
      issued_at: dispatch.issued_at,
      job_id: dispatch.job_id,
      claimed_at: dispatch.claimed_at ?? dispatch.issued_at,
      started_at: dispatch.started_at ?? dispatch.claimed_at ?? dispatch.issued_at,
    }
  }
  if (dispatch.state === "claimed" && dispatch.job_id) {
    return {
      kind: `${prefix}_claimed` as "worker_claimed",
      key: dispatch.key,
      issued_at: dispatch.issued_at,
      job_id: dispatch.job_id,
      claimed_at: dispatch.claimed_at ?? dispatch.issued_at,
    }
  }
  return { kind: `${prefix}_issued` as "worker_issued", key: dispatch.key, issued_at: dispatch.issued_at }
}

function dispatchFromState(state: TaskState | PhaseState): DispatchView | undefined {
  switch (state.kind) {
    case "worker_issued":
      return { key: state.key, role: "worker", state: "issued", issued_at: state.issued_at }
    case "reviewer_issued":
      return { key: state.key, role: "reviewer", state: "issued", issued_at: state.issued_at }
    case "architect_issued":
      return { key: state.key, role: "architect", state: "issued", issued_at: state.issued_at }
    case "worker_claimed":
      return { ...state, role: "worker", state: "claimed" }
    case "reviewer_claimed":
      return { ...state, role: "reviewer", state: "claimed" }
    case "architect_claimed":
      return { ...state, role: "architect", state: "claimed" }
    case "worker_running":
      return { ...state, role: "worker", state: "started" }
    case "reviewer_running":
      return { ...state, role: "reviewer", state: "started" }
    case "architect_running":
      return { ...state, role: "architect", state: "started" }
    default:
      return
  }
}

function claimTask(task: TaskRuntime, jobID: string) {
  const state = task.state
  if (state.kind === "worker_issued") {
    setTaskState(task, {
      kind: "worker_claimed",
      key: state.key,
      issued_at: state.issued_at,
      job_id: jobID,
      claimed_at: Date.now(),
    })
  }
  if (state.kind === "reviewer_issued") {
    setTaskState(task, {
      kind: "reviewer_claimed",
      key: state.key,
      issued_at: state.issued_at,
      job_id: jobID,
      claimed_at: Date.now(),
    })
  }
}

function claimPhase(phase: PhaseRuntime, jobID: string) {
  if (phase.state.kind !== "architect_issued") return
  setPhaseState(phase, {
    kind: "architect_claimed",
    key: phase.state.key,
    issued_at: phase.state.issued_at,
    job_id: jobID,
    claimed_at: Date.now(),
  })
}

function startTask(task: TaskRuntime, jobID: string) {
  const state = task.state
  if (state.kind !== "worker_claimed" && state.kind !== "reviewer_claimed") return false
  if (state.job_id !== jobID) return false
  setTaskState(task, {
    kind: state.kind === "worker_claimed" ? "worker_running" : "reviewer_running",
    key: state.key,
    issued_at: state.issued_at,
    job_id: state.job_id,
    claimed_at: state.claimed_at,
    started_at: Date.now(),
  })
  return true
}

function startPhase(phase: PhaseRuntime, jobID: string) {
  if (phase.state.kind !== "architect_claimed" || phase.state.job_id !== jobID) return false
  setPhaseState(phase, {
    kind: "architect_running",
    key: phase.state.key,
    issued_at: phase.state.issued_at,
    job_id: phase.state.job_id,
    claimed_at: phase.state.claimed_at,
    started_at: Date.now(),
  })
  return true
}

function releaseTask(task: TaskRuntime, jobID: string) {
  const state = task.state
  if (state.kind !== "worker_claimed" && state.kind !== "reviewer_claimed") return false
  if (state.job_id !== jobID) return false
  setTaskState(task, {
    kind: state.kind === "worker_claimed" ? "worker_issued" : "reviewer_issued",
    key: state.key,
    issued_at: 0,
  })
  return true
}

function releasePhase(phase: PhaseRuntime, jobID: string) {
  if (phase.state.kind !== "architect_claimed" || phase.state.job_id !== jobID) return false
  setPhaseState(phase, { kind: "architect_issued", key: phase.state.key, issued_at: 0 })
  return true
}

function setTaskState(task: TaskRuntime, state: TaskState) {
  task.state = state
  task.revision++
}

function assertTaskTransition(task: TaskRuntime, allowed: boolean, target: string) {
  if (!allowed) throw new Error(`Invalid task transition: ${task.state.kind} -> ${target}`)
}

function setPhaseState(phase: PhaseRuntime, state: PhaseState) {
  phase.state = state
  phase.revision++
}

function dispatchSequence(key?: string) {
  const sequence = Number(key?.split("#").at(-1))
  return Number.isInteger(sequence) && sequence > 0 ? sequence : 0
}

export function taskGraphPath(execution: CoordinatorExecution) {
  return path.join(execution.directory, "plan", "task-graph.json")
}

function executionDirectory(projectDir: string, executionID: string) {
  return path.join(projectDir, ".stodex", "executions", executionID)
}

function ensureExecutionDirectory(execution: CoordinatorExecution) {
  const manifest = path.join(execution.directory, "manifest.json")
  const bootstrap = !fs.existsSync(manifest)
  fs.mkdirSync(path.join(execution.directory, "plan"), { recursive: true })
  fs.mkdirSync(path.join(execution.directory, "artifacts"), { recursive: true })
  fs.mkdirSync(path.join(execution.directory, "log"), { recursive: true })
  if (bootstrap) {
    writeJsonOnce(manifest, {
      schema_version: 4,
      execution_id: execution.id,
      root_session_id: execution.root_session_id,
      label: execution.label,
      description: execution.description,
      created_at: new Date(execution.created_at).toISOString(),
      status: execution.status,
      review_protocol: execution.review_protocol,
      context_protocol: execution.context_protocol,
      max_concurrency: execution.max_concurrency,
      legacy_import: execution.legacy ? { source: "unknown-pre-v3" } : null,
    })
    return
  }
  const snapshot = JSON.parse(fs.readFileSync(manifest, "utf-8")) as {
    status?: CoordinatorExecution["status"]
    max_concurrency?: number
  }
  if (snapshot.status !== execution.status || snapshot.max_concurrency !== execution.max_concurrency) {
    enqueueExecutionManifestSync(execution)
  }
}

export function setTaskInvalidSpecBlocked(task: TaskRuntime, reason: string, specHash: string) {
  assertTaskTransition(task, task.state.kind !== "completed" && task.state.kind !== "cancelled", "blocked")
  setTaskState(task, { kind: "blocked", code: "invalid_spec", reason: reason.slice(0, 1500), spec_hash: specHash })
}

export function submitCoordinatorReviewDecision(input: {
  project_directory: string
  session_id: string
  verdict: CoordinatorReviewDecision["verdict"]
  reasons: string[]
}): CoordinatorReviewDecision {
  const project = path.resolve(input.project_directory)
  const reasons = input.reasons
    .map((reason) => reason.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((reason) => reason.slice(0, 500))
  if (input.verdict !== "pass" && reasons.length === 0) throw new Error(`${input.verdict} verdict requires reasons`)
  return withDatabase(project, (database) =>
    transaction(database, () => {
      const scope = database
        .statement(
          "SELECT execution_id, role, task_id, artifact_revision FROM coordinator_session_scope WHERE session_id = ?",
        )
        .get<{
          execution_id: string
          role: string
          task_id: string | null
          artifact_revision: string | null
        }>(input.session_id)
      if (!scope || scope.role !== "reviewer" || !scope.task_id || !scope.artifact_revision) {
        throw new Error("coordinator_review_verdict is only available inside an active reviewer dispatch")
      }
      const job = database
        .statement(
          "SELECT execution_id, dispatch_key, task_id, role, artifact_revision, status FROM coordinator_job WHERE id = ?",
        )
        .get<{
          execution_id: string
          dispatch_key: string
          task_id: string
          role: string
          artifact_revision: string | null
          status: CoordinatorJobStatus
        }>(input.session_id)
      if (
        !job ||
        job.role !== "reviewer" ||
        !["claimed", "running"].includes(job.status) ||
        job.execution_id !== scope.execution_id ||
        job.task_id !== scope.task_id ||
        job.artifact_revision !== scope.artifact_revision
      ) {
        throw new Error("Reviewer job identity no longer matches the active coordinator scope")
      }
      const dispatch = database
        .statement("SELECT state, job_id, artifact_revision FROM coordinator_dispatch WHERE key = ?")
        .get<{ state: string; job_id: string | null; artifact_revision: string | null }>(job.dispatch_key)
      if (
        !dispatch ||
        !["claimed", "started"].includes(dispatch.state) ||
        dispatch.job_id !== input.session_id ||
        dispatch.artifact_revision !== scope.artifact_revision
      ) {
        throw new Error("Reviewer dispatch is stale or belongs to another artifact")
      }
      const runtime = database
        .statement("SELECT data FROM coordinator_runtime WHERE execution_id = ?")
        .get<{ data: string }>(scope.execution_id)
      const task = runtime ? (JSON.parse(runtime.data) as TaskRuntimeFile).tasks[scope.task_id] : undefined
      const existing = database
        .statement(
          "SELECT reviewer_job_id, execution_id, task_id, dispatch_key, artifact_revision, verdict, reasons, " +
            "produced_graph_revision, produced_spec_hash, submitted_at FROM coordinator_review_decision WHERE reviewer_job_id = ?",
        )
        .get<ReviewDecisionRow>(input.session_id)
      if (existing) {
        const decision = reviewDecisionFromRow(existing)
        if (decision.verdict === input.verdict && JSON.stringify(decision.reasons) === JSON.stringify(reasons)) {
          return decision
        }
        throw new Error("Reviewer job already submitted a conflicting verdict")
      }
      const submittedAt = Date.now()
      database
        .statement(
          "INSERT INTO coordinator_review_decision " +
            "(reviewer_job_id, execution_id, task_id, dispatch_key, artifact_revision, verdict, reasons, " +
            "produced_graph_revision, produced_spec_hash, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.session_id,
          scope.execution_id,
          scope.task_id,
          job.dispatch_key,
          scope.artifact_revision,
          input.verdict,
          JSON.stringify(reasons),
          task?.artifact_graph_revision ?? null,
          task?.artifact_spec_hash ?? null,
          submittedAt,
        )
      return {
        reviewer_job_id: input.session_id,
        execution_id: scope.execution_id,
        task_id: scope.task_id,
        dispatch_key: job.dispatch_key,
        artifact_revision: scope.artifact_revision,
        verdict: input.verdict,
        reasons,
        ...(task?.artifact_graph_revision === undefined
          ? {}
          : { produced_graph_revision: task.artifact_graph_revision }),
        ...(task?.artifact_spec_hash ? { produced_spec_hash: task.artifact_spec_hash } : {}),
        submitted_at: submittedAt,
      }
    }),
  )
}

export function readCoordinatorReviewDecision(
  execution: CoordinatorExecution,
  reviewerJobID: string,
): CoordinatorReviewDecision | null {
  return withDatabase(execution.project_directory, (database) => {
    const row = database
      .statement(
        "SELECT reviewer_job_id, execution_id, task_id, dispatch_key, artifact_revision, verdict, reasons, " +
          "produced_graph_revision, produced_spec_hash, submitted_at FROM coordinator_review_decision " +
          "WHERE reviewer_job_id = ? AND execution_id = ?",
      )
      .get<ReviewDecisionRow>(reviewerJobID, execution.id)
    return row ? reviewDecisionFromRow(row) : null
  })
}

function enqueueExecutionManifestSync(execution: CoordinatorExecution) {
  withDatabase(execution.project_directory, (database) =>
    transaction(database, () => persistMutation(database, execution, { outbox: [{ kind: "sync_manifest" }] })),
  )
}

function readLegacyTaskGraph(file: string): TaskGraph {
  if (!fs.existsSync(file)) throw new Error(`Legacy task graph does not exist: ${file}`)
  const graph = JSON.parse(fs.readFileSync(file, "utf-8")) as TaskGraph
  if (!Array.isArray(graph.tasks) || graph.tasks.length === 0) {
    throw new Error(`Legacy task graph has no tasks: ${file}`)
  }
  return graph
}

function legacyFingerprint(directory: string) {
  const hash = createHash("sha256")
  for (const name of ["plan", "artifacts"]) {
    const root = path.join(directory, name)
    if (!fs.existsSync(root)) continue
    for (const file of legacyFiles(root)) {
      hash.update(`${name}/${path.relative(root, file).replaceAll("\\", "/")}\0`)
      hash.update(fs.readFileSync(file))
      hash.update("\0")
    }
  }
  return hash.digest("hex")
}

function legacyFiles(directory: string): string[] {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isSymbolicLink())
        throw new Error(`Legacy import rejects symbolic link: ${path.join(directory, entry.name)}`)
      const target = path.join(directory, entry.name)
      if (entry.isDirectory()) return legacyFiles(target)
      return entry.isFile() ? [target] : []
    })
    .toSorted()
}

function withDatabase<T>(projectDir: string, fn: (database: CoordinatorDatabase) => T): T {
  const directory = path.join(projectDir, ".stodex", "local")
  fs.mkdirSync(directory, { recursive: true })
  const database = openCoordinatorDatabase(path.join(directory, "coordinator.sqlite"))
  try {
    database.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
    )
    migrateCoordinatorDatabase(database)
    migrateLegacyImport(database, projectDir)
    migrateSessionHistory(database)
    return fn(database)
  } finally {
    database.close()
  }
}

function transaction<T>(database: CoordinatorDatabase, fn: () => T): T {
  database.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    database.exec("COMMIT")
    return result
  } catch (cause) {
    database.exec("ROLLBACK")
    throw cause
  }
}

type ExecutionRow = {
  id: string
  root_session_id: string
  label: string | null
  description: string | null
  created_at: number
  status: CoordinatorExecution["status"]
  legacy: number
  graph_revision: number
  last_resumed_revision: number
  graph_hash: string | null
  control_epoch: number
  max_concurrency: number
  review_protocol: CoordinatorExecution["review_protocol"]
  context_protocol: CoordinatorExecution["context_protocol"]
}

type ReviewDecisionRow = Omit<
  CoordinatorReviewDecision,
  "reasons" | "produced_graph_revision" | "produced_spec_hash"
> & {
  reasons: string
  produced_graph_revision: number | null
  produced_spec_hash: string | null
}

function reviewDecisionFromRow(row: ReviewDecisionRow): CoordinatorReviewDecision {
  return {
    reviewer_job_id: row.reviewer_job_id,
    execution_id: row.execution_id,
    task_id: row.task_id,
    dispatch_key: row.dispatch_key,
    artifact_revision: row.artifact_revision,
    verdict: row.verdict,
    reasons: JSON.parse(row.reasons) as string[],
    ...(row.produced_graph_revision === null ? {} : { produced_graph_revision: row.produced_graph_revision }),
    ...(row.produced_spec_hash === null ? {} : { produced_spec_hash: row.produced_spec_hash }),
    submitted_at: row.submitted_at,
  }
}

type CoordinatorJobRow = Omit<
  CoordinatorJob,
  "artifact_revision" | "provider_id" | "started_at" | "finished_at" | "cancel_requested_at" | "output" | "error"
> & {
  artifact_revision: string | null
  provider_id: string | null
  started_at: number | null
  finished_at: number | null
  cancel_requested_at: number | null
  output: string | null
  error: string | null
}

function coordinatorJobFromRow(row: CoordinatorJobRow): CoordinatorJob {
  return {
    id: row.id,
    execution_id: row.execution_id,
    dispatch_key: row.dispatch_key,
    task_id: row.task_id,
    role: row.role,
    ...(row.artifact_revision ? { artifact_revision: row.artifact_revision } : {}),
    ...(row.provider_id ? { provider_id: row.provider_id } : {}),
    owner_process_id: row.owner_process_id,
    owner_epoch: row.owner_epoch,
    status: row.status,
    created_at: row.created_at,
    ...(row.started_at === null ? {} : { started_at: row.started_at }),
    heartbeat_at: row.heartbeat_at,
    lease_expires_at: row.lease_expires_at,
    ...(row.finished_at === null ? {} : { finished_at: row.finished_at }),
    ...(row.cancel_requested_at === null ? {} : { cancel_requested_at: row.cancel_requested_at }),
    ...(row.output === null ? {} : { output: row.output }),
    ...(row.error === null ? {} : { error: row.error }),
  }
}

function orphanExpiredJobs(
  database: CoordinatorDatabase,
  now: number,
  executionID?: string,
  activeJobIDs?: ReadonlySet<string>,
) {
  const rows = database
    .statement(
      "SELECT id FROM coordinator_job WHERE status IN ('claimed', 'running') AND lease_expires_at <= ?" +
        (executionID ? " AND execution_id = ?" : ""),
    )
    .all<{ id: string }>(now, ...(executionID ? [executionID] : []))
  if (rows.length === 0) return 0
  const ids = rows.map((row) => row.id).filter((id) => !activeJobIDs?.has(id))
  if (ids.length === 0) return 0
  database
    .statement(
      `UPDATE coordinator_job SET status = 'orphaned', finished_at = ?, error = ? WHERE id IN (${ids.map(() => "?").join(",")}) AND status IN ('claimed', 'running')`,
    )
    .run(now, "Coordinator job owner lease expired", ...ids)
  database
    .statement(`DELETE FROM coordinator_concurrency_slot WHERE job_id IN (${ids.map(() => "?").join(",")})`)
    .run(...ids)
  return ids.length
}

function executionForSession(database: CoordinatorDatabase, projectDir: string, sessionID: string) {
  const row = database
    .statement(
      "SELECT e.id, e.root_session_id, e.label, e.description, e.created_at, e.status, e.legacy, e.graph_revision, e.graph_hash, " +
        "e.last_resumed_revision, e.control_epoch, e.max_concurrency, e.review_protocol, e.context_protocol " +
        "FROM coordinator_session_binding b JOIN coordinator_execution e ON e.id = b.execution_id " +
        "WHERE b.session_id = ?",
    )
    .get<ExecutionRow>(sessionID)
  return row ? executionFromRow(projectDir, row) : null
}

function executionByID(database: CoordinatorDatabase, projectDir: string, executionID: string) {
  const row = database
    .statement(
      "SELECT id, root_session_id, label, description, created_at, status, legacy, graph_revision, last_resumed_revision, graph_hash, control_epoch, " +
        "max_concurrency, review_protocol, context_protocol " +
        "FROM coordinator_execution WHERE id = ?",
    )
    .get<ExecutionRow>(executionID)
  return row ? executionFromRow(projectDir, row) : null
}

function executionFromRow(projectDir: string, row: ExecutionRow): CoordinatorExecution {
  return {
    id: row.id,
    project_directory: projectDir,
    directory: executionDirectory(projectDir, row.id),
    root_session_id: row.root_session_id,
    ...(row.label ? { label: row.label } : {}),
    ...(row.description ? { description: row.description } : {}),
    created_at: row.created_at,
    status: row.status,
    legacy: row.legacy === 1,
    graph_revision: row.graph_revision,
    last_resumed_revision: row.last_resumed_revision,
    ...(row.graph_hash ? { graph_hash: row.graph_hash } : {}),
    control_epoch: row.control_epoch,
    max_concurrency: row.max_concurrency,
    review_protocol: row.review_protocol,
    context_protocol: row.context_protocol,
  }
}

function activateSessionExecution(
  database: CoordinatorDatabase,
  sessionID: string,
  executionID: string,
  activatedAt: number,
) {
  database
    .statement(
      "UPDATE coordinator_session_execution_history SET deactivated_at = ? " +
        "WHERE session_id = ? AND deactivated_at IS NULL AND execution_id <> ?",
    )
    .run(activatedAt, sessionID, executionID)
  database
    .statement(
      "INSERT INTO coordinator_session_execution_history " +
        "(session_id, execution_id, activated_at, deactivated_at) VALUES (?, ?, ?, NULL) " +
        "ON CONFLICT(session_id) WHERE deactivated_at IS NULL DO UPDATE SET " +
        "execution_id = excluded.execution_id, activated_at = excluded.activated_at",
    )
    .run(sessionID, executionID, activatedAt)
  database
    .statement(
      "INSERT INTO coordinator_session_binding (session_id, execution_id, bound_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(session_id) DO UPDATE SET execution_id = excluded.execution_id, bound_at = excluded.bound_at",
    )
    .run(sessionID, executionID, activatedAt)
}

function migrateSessionHistory(database: CoordinatorDatabase) {
  const missing =
    "SELECT b.session_id, b.execution_id, b.bound_at, NULL FROM coordinator_session_binding b " +
    "WHERE NOT EXISTS (SELECT 1 FROM coordinator_session_execution_history h " +
    "WHERE h.session_id = b.session_id AND h.deactivated_at IS NULL)"
  // Even an ignored AUTOINCREMENT insert writes sqlite_sequence. Avoid opening a
  // write transaction on every read: closing it can checkpoint WAL synchronously.
  if (!database.statement(missing + " LIMIT 1").get()) return
  database
    .statement(
      "INSERT OR IGNORE INTO coordinator_session_execution_history " +
        "(session_id, execution_id, activated_at, deactivated_at) " +
        missing,
    )
    .run()
}

function migrateLegacyImport(database: CoordinatorDatabase, projectDir: string) {
  const legacy = database
    .statement("SELECT id, created_at FROM coordinator_execution WHERE legacy = 1 ORDER BY created_at LIMIT 1")
    .get<{ id: string; created_at: number }>()
  if (!legacy) return
  const source = path.join(projectDir, ".stodex", "shared")
  const normalized = process.platform === "win32" ? source.toLowerCase() : source
  if (
    database
      .statement("SELECT 1 FROM coordinator_legacy_import WHERE source_path = ? OR execution_id = ? LIMIT 1")
      .get(normalized, legacy.id)
  )
    return
  database
    .statement(
      "INSERT OR IGNORE INTO coordinator_legacy_import " +
        "(source_path, execution_id, imported_at, source_fingerprint) VALUES (?, ?, ?, ?)",
    )
    .run(normalized, legacy.id, legacy.created_at, "unknown-pre-v3")
}

function acquireCoordinatorLease(execution: CoordinatorExecution, ownerID: string, ttl: number): CoordinatorLease {
  return withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const now = Date.now()
      const current = database
        .statement("SELECT owner_id, epoch, expires_at FROM coordinator_scheduler_lease WHERE execution_id = ?")
        .get<{ owner_id: string; epoch: number; expires_at: number }>(execution.id)
      if (current && current.owner_id !== ownerID && current.expires_at > now) {
        throw new CoordinatorLeaseConflictError(execution.id, current.owner_id, current.expires_at)
      }
      const epoch = current?.owner_id === ownerID ? current.epoch : (current?.epoch ?? 0) + 1
      database
        .statement(
          "INSERT INTO coordinator_scheduler_lease (execution_id, owner_id, epoch, expires_at) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(execution_id) DO UPDATE SET owner_id = excluded.owner_id, epoch = excluded.epoch, expires_at = excluded.expires_at",
        )
        .run(execution.id, ownerID, epoch, now + Math.max(30_000, ttl))
      return { owner_id: ownerID, epoch }
    }),
  )
}

function assertCoordinatorLease(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  lease: CoordinatorLease,
) {
  const current = database
    .statement("SELECT owner_id, epoch, expires_at FROM coordinator_scheduler_lease WHERE execution_id = ?")
    .get<{ owner_id: string; epoch: number; expires_at: number }>(execution.id)
  if (
    !current ||
    current.owner_id !== lease.owner_id ||
    current.epoch !== lease.epoch ||
    current.expires_at <= Date.now()
  ) {
    throw new Error(`Coordinator scheduler lease was fenced for ${execution.id}`)
  }
}

function executionFromDispatch(projectDir: string, key: string) {
  const separator = key.indexOf("/")
  if (separator <= 0) return null
  return getCoordinatorExecution(projectDir, key.slice(0, separator))
}

function mutateRuntime<T>(
  execution: CoordinatorExecution,
  graph: TaskGraph,
  fn: (runtime: TaskRuntimeFile, database: CoordinatorDatabase) => T,
): T {
  return withDatabase(execution.project_directory, (database) =>
    transaction(database, () => {
      const runtime =
        readRuntimeFile(database, execution) ?? readLegacyRuntime(execution) ?? migrateRuntime(graph, execution)
      const result = fn(runtime, database)
      writeRuntime(database, execution, runtime)
      return result
    }),
  )
}

function writeRuntime(database: CoordinatorDatabase, execution: CoordinatorExecution, runtime: TaskRuntimeFile) {
  const revision = runtime.revision
  const next = { ...runtime, revision: revision + 1 }
  const updated = database
    .statement(
      "UPDATE coordinator_runtime_meta SET revision = ?, architect_dispatch_total = ?, graph_revision = ?, graph_hash = ? " +
        "WHERE execution_id = ? AND revision = ?",
    )
    .run(
      next.revision,
      runtime.architect_dispatch_total,
      runtime.graph_revision,
      runtime.graph_hash ?? null,
      execution.id,
      revision,
    )
  if (updated.changes === 0) {
    const inserted = database
      .statement(
        "INSERT OR IGNORE INTO coordinator_runtime_meta " +
          "(execution_id, revision, architect_dispatch_total, graph_revision, graph_hash) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        execution.id,
        next.revision,
        runtime.architect_dispatch_total,
        runtime.graph_revision,
        runtime.graph_hash ?? null,
      )
    if (inserted.changes === 0) throw new Error(`Coordinator runtime revision conflict for ${execution.id}`)
  }
  persistRuntimeRows(database, execution, runtime)
  database
    .statement(
      "INSERT INTO coordinator_runtime (execution_id, revision, data) VALUES (?, ?, ?) " +
        "ON CONFLICT(execution_id) DO UPDATE SET revision = excluded.revision, data = excluded.data",
    )
    .run(execution.id, next.revision, JSON.stringify(next))
  runtime.revision = next.revision
}

function initializeNormalizedRuntime(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  runtime: TaskRuntimeFile,
) {
  database
    .statement(
      "INSERT OR IGNORE INTO coordinator_runtime_meta " +
        "(execution_id, revision, architect_dispatch_total, graph_revision, graph_hash) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      execution.id,
      runtime.revision,
      runtime.architect_dispatch_total,
      runtime.graph_revision,
      runtime.graph_hash ?? null,
    )
  persistRuntimeRows(database, execution, runtime, true)
  database
    .statement("INSERT OR IGNORE INTO coordinator_runtime (execution_id, revision, data) VALUES (?, ?, ?)")
    .run(execution.id, runtime.revision, JSON.stringify(runtime))
}

function persistRuntimeRows(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  runtime: TaskRuntimeFile,
  insertOnly = false,
) {
  const taskStatement = database.statement(
    insertOnly
      ? "INSERT OR IGNORE INTO coordinator_task_runtime (execution_id, task_id, revision, state_kind, data) VALUES (?, ?, ?, ?, ?)"
      : "INSERT INTO coordinator_task_runtime (execution_id, task_id, revision, state_kind, data) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(execution_id, task_id) DO UPDATE SET revision = excluded.revision, state_kind = excluded.state_kind, data = excluded.data",
  )
  Object.entries(runtime.tasks).forEach(([taskID, task]) => {
    taskStatement.run(execution.id, taskID, task.revision, task.state.kind, JSON.stringify(task))
    persistTaskDispatch(database, execution, taskID, task)
    if (task.artifact_revision) {
      database
        .statement(
          "INSERT INTO coordinator_attempt " +
            "(execution_id, task_id, revision, worker_job_id, status, committed_at) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(execution_id, task_id, revision) DO UPDATE SET " +
            "worker_job_id = COALESCE(excluded.worker_job_id, coordinator_attempt.worker_job_id), " +
            "status = CASE WHEN coordinator_attempt.status = 'committed' THEN 'committed' ELSE excluded.status END, " +
            "committed_at = COALESCE(excluded.committed_at, coordinator_attempt.committed_at)",
        )
        .run(
          execution.id,
          taskID,
          task.artifact_revision,
          task.artifact_job_id ?? null,
          task.artifact_committed_at === undefined ? "open" : "staged",
          task.artifact_committed_at ?? null,
        )
    }
  })
  if (!insertOnly) {
    const taskIDs = Object.keys(runtime.tasks)
    database
      .statement(
        taskIDs.length === 0
          ? "DELETE FROM coordinator_task_runtime WHERE execution_id = ?"
          : `DELETE FROM coordinator_task_runtime WHERE execution_id = ? AND task_id NOT IN (${taskIDs.map(() => "?").join(",")})`,
      )
      .run(execution.id, ...taskIDs)
  }

  const phaseStatement = database.statement(
    insertOnly
      ? "INSERT OR IGNORE INTO coordinator_phase_runtime (execution_id, phase_id, revision, state_kind, data) VALUES (?, ?, ?, ?, ?)"
      : "INSERT INTO coordinator_phase_runtime (execution_id, phase_id, revision, state_kind, data) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(execution_id, phase_id) DO UPDATE SET revision = excluded.revision, state_kind = excluded.state_kind, data = excluded.data",
  )
  Object.entries(runtime.phases).forEach(([phaseID, phase]) => {
    phaseStatement.run(execution.id, phaseID, phase.revision, phase.state.kind, JSON.stringify(phase))
    persistPhaseDispatch(database, execution, phaseID, phase)
  })
}

function persistTaskDispatch(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  taskID: string,
  task: TaskRuntime,
) {
  const dispatch = taskDispatch(task)
  database
    .statement(
      "UPDATE coordinator_dispatch SET state = 'superseded' " +
        "WHERE execution_id = ? AND subject_id = ? AND state IN ('issued', 'claimed', 'started') AND key <> ?",
    )
    .run(execution.id, taskID, dispatch?.key ?? "")
  if (!dispatch) return
  database
    .statement(
      "INSERT INTO coordinator_dispatch " +
        "(key, execution_id, subject_id, role, state, job_id, issued_at, claimed_at, started_at, artifact_revision, control_epoch) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " +
        "(SELECT control_epoch FROM coordinator_execution WHERE id = ?)) ON CONFLICT(key) DO UPDATE SET " +
        "state = excluded.state, job_id = excluded.job_id, claimed_at = excluded.claimed_at, " +
        "started_at = excluded.started_at, artifact_revision = excluded.artifact_revision",
    )
    .run(
      dispatch.key,
      execution.id,
      taskID,
      dispatch.role,
      dispatch.state,
      dispatch.job_id ?? null,
      dispatch.issued_at,
      dispatch.claimed_at ?? null,
      dispatch.started_at ?? null,
      task.artifact_revision ?? null,
      execution.id,
    )
}

function persistPhaseDispatch(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  phaseID: string,
  phase: PhaseRuntime,
) {
  const subjectID = `phase-${phaseID}`
  const dispatch = phaseDispatch(phase)
  database
    .statement(
      "UPDATE coordinator_dispatch SET state = 'superseded' " +
        "WHERE execution_id = ? AND subject_id = ? AND state IN ('issued', 'claimed', 'started') AND key <> ?",
    )
    .run(execution.id, subjectID, dispatch?.key ?? "")
  if (!dispatch) return
  database
    .statement(
      "INSERT INTO coordinator_dispatch " +
        "(key, execution_id, subject_id, role, state, job_id, issued_at, claimed_at, started_at, artifact_revision, control_epoch) " +
        "VALUES (?, ?, ?, 'architect', ?, ?, ?, ?, ?, NULL, " +
        "(SELECT control_epoch FROM coordinator_execution WHERE id = ?)) ON CONFLICT(key) DO UPDATE SET " +
        "state = excluded.state, job_id = excluded.job_id, claimed_at = excluded.claimed_at, started_at = excluded.started_at",
    )
    .run(
      dispatch.key,
      execution.id,
      subjectID,
      dispatch.state,
      dispatch.job_id ?? null,
      dispatch.issued_at,
      dispatch.claimed_at ?? null,
      dispatch.started_at ?? null,
      execution.id,
    )
}

function persistMutation(
  database: CoordinatorDatabase,
  execution: CoordinatorExecution,
  mutation?: CoordinatorRuntimeMutation,
) {
  if (mutation?.execution_status) {
    database
      .statement("UPDATE coordinator_execution SET status = ? WHERE id = ?")
      .run(mutation.execution_status, execution.id)
  }
  const dispatchActionInserted =
    mutation?.dispatch_actions
      ?.map((action) => {
        const inserted = database
          .statement(
            "INSERT INTO coordinator_dispatch_action " +
              "(dispatch_key, action, subagent_type, prompt, description, workdir, spec_hash, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dispatch_key) DO NOTHING",
          )
          .run(
            action.dispatch_key,
            action.action,
            action.subagent_type,
            action.prompt,
            action.description,
            action.workdir,
            action.spec_hash ?? null,
            Date.now(),
          )
        if (inserted.changes > 0) return true
        database
          .statement(
            "UPDATE coordinator_dispatch_action SET action = ?, subagent_type = ?, prompt = ?, description = ? " +
              "WHERE dispatch_key = ?",
          )
          .run(action.action, action.subagent_type, action.prompt, action.description, action.dispatch_key)
        return false
      })
      .some(Boolean) ?? false
  mutation?.events?.forEach((event) => {
    const id = `evt_${ulid().toLowerCase()}`
    database
      .statement("INSERT INTO coordinator_event (id, execution_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, execution.id, event.type, JSON.stringify(event), Date.now())
  })
  const outbox = [
    ...(mutation?.outbox ?? []),
    ...(mutation?.execution_status && !mutation.outbox?.some((item) => item.kind === "sync_manifest")
      ? [{ kind: "sync_manifest" as const }]
      : []),
  ]
  const outboxInserted = outbox
    .map((item) => {
      const id = `out_${ulid().toLowerCase()}`
      const idempotencyKey =
        item.kind === "cancel_job"
          ? `cancel:${item.job_id}`
          : item.kind === "sync_manifest"
            ? (() => {
                const current = database
                  .statement("SELECT status, control_epoch, graph_revision FROM coordinator_execution WHERE id = ?")
                  .get<{ status: string; control_epoch: number; graph_revision: number }>(execution.id)
                return `manifest:${current?.status}:${current?.control_epoch}:${current?.graph_revision}`
              })()
            : item.kind === "publish_file"
              ? `publish:${item.target}:${item.expected_sha256}`
              : item.kind === "cleanup_scratch"
                ? `cleanup:${item.task_id}:${item.artifact_revision}`
                : `notify:${item.notification_id}`
      const now = Date.now()
      const inserted = database
        .statement(
          "INSERT OR IGNORE INTO coordinator_outbox " +
            "(id, execution_id, kind, payload, idempotency_key, created_at, attempts, next_attempt_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
        )
        .run(id, execution.id, item.kind, JSON.stringify(item), idempotencyKey, now, now)
      if (item.kind === "cancel_job") {
        database
          .statement(
            "UPDATE coordinator_job SET cancel_requested_at = COALESCE(cancel_requested_at, ?) " +
              "WHERE id = ? AND execution_id = ? AND status IN ('claimed', 'running')",
          )
          .run(Date.now(), item.job_id, execution.id)
      }
      return inserted.changes > 0
    })
    .some(Boolean)
  if (outboxInserted || dispatchActionInserted) {
    persistWake(database, execution.project_directory, execution.id, "runtime_mutation", Date.now())
    signalCoordinatorProject(execution.project_directory)
  }
}

function writeJson(filePath: string, value: unknown) {
  if (!fs.existsSync(path.dirname(filePath))) fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${ulid().toLowerCase()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), "utf-8")
    fs.renameSync(temporary, filePath)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function writeTaskGraphProjection(filePath: string, value: unknown) {
  try {
    writeJson(filePath, value)
  } catch {
    // SQLite is authoritative; projection repair failure must not make a committed graph publication appear to fail.
  }
}

function unsafeWorkdirPath(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || raw.trim() === "") return "必须是非空字符串；省略字段表示项目根"
  const normalized = raw.trim().replaceAll("\\", "/")
  if (normalized === ".") return undefined
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return "必须是相对项目根的路径"
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".")
  if (segments.length === 0) return "路径为空"
  if (segments.includes("..")) return "不能包含 .. （禁止逃出项目根）"
  if (segments[0]?.toLowerCase() === ".stodex") return "不能指向 .stodex"
  return undefined
}

function outputWithinWorkdir(output: string, workdir: string) {
  if (workdir === ".") return true
  const outputSegments = output
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .map((segment) => segment.toLowerCase())
  const workdirSegments = workdir
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .map((segment) => segment.toLowerCase())
  return workdirSegments.every((segment, index) => outputSegments[index] === segment)
}

function writeJsonOnce(filePath: string, value: unknown) {
  if (!fs.existsSync(path.dirname(filePath))) fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${ulid().toLowerCase()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), "utf-8")
  try {
    fs.linkSync(temporary, filePath)
  } catch (cause) {
    if (!fs.existsSync(filePath)) throw cause
    JSON.parse(fs.readFileSync(filePath, "utf-8"))
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter((entry) => entry[1] !== undefined)
      .toSorted((a, b) => a[0].localeCompare(b[0]))
      .map((entry) => `${JSON.stringify(entry[0])}:${canonicalJson(entry[1])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function readJsonHash(file: string) {
  try {
    return createHash("sha256")
      .update(canonicalJson(JSON.parse(fs.readFileSync(file, "utf-8"))))
      .digest("hex")
  } catch {
    return undefined
  }
}

function persistWake(
  database: CoordinatorDatabase,
  projectDirectory: string,
  executionID: string,
  reason: string,
  now: number,
) {
  database
    .statement(
      "INSERT INTO coordinator_reactor_wake " +
        "(project_directory, execution_id, reason, revision, created_at) VALUES (?, ?, ?, 1, ?) " +
        "ON CONFLICT(project_directory, execution_id) DO UPDATE SET reason = excluded.reason, " +
        "revision = coordinator_reactor_wake.revision + 1, created_at = excluded.created_at, " +
        "claimed_by = NULL, claim_expires_at = NULL, completed_at = NULL",
    )
    .run(path.resolve(projectDirectory), executionID, reason.slice(0, 120), now)
}
