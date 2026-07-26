/**
 * 执行证据采集：从**运行时记录的工具调用**里提取"代理实际做了什么"。
 *
 * 为什么需要这一层：原本的证据门禁是拿正则去匹 worker 自己写的散文
 * （"运行输出"「N/N 全部通过」这类词），打几个字就能过——它验证的是措辞，不是事实。
 * 而工具调用记录由运行时写入：命令原文、退出码、输出、时间戳，代理**无法伪造一条
 * 它没有发起过的调用**。证据的信任根应该落在这里。
 *
 * 本模块是纯函数，不碰 IO 之外的状态，便于单测。
 */

import fs from "fs"
import path from "path"
import { ShellID } from "./shell/id"

/**
 * 各验证方式认哪些工具的调用算证据（"哪些工具算数"随 mode 变，采集机制本身不变）。
 * 名字必须与 Tool.define 注册的真实 ID 逐字一致——此前写成 "fetch"/"search"（真实 ID 是
 * webfetch/websearch），factual_verification 的门禁就永远匹配不到成功调用：worker 只要有
 * 任何工具记录就被判"没查过资料"，烧光预算落 blocked（保证性的死亡通道）。
 */
export const SHELL_TOOLS = [ShellID.ToolID] as const
export const WEB_TOOLS = ["webfetch", "websearch"] as const

export interface ToolExecution {
  tool: string
  /** 调用是否成功完成：状态 completed，且在有退出码时要求为 0。 */
  ok: boolean
  /** shell 调用的命令原文。 */
  command?: string
  /** fetch/search 的目标。 */
  target?: string
  /** shell 退出码（运行时记录，非代理自述）。 */
  exitCode?: number
  startedAt: number
  endedAt: number
  outputExcerpt: string
}

/** 消息 part 的最小结构（只取本模块需要的字段，避免与 schema 强耦合）。 */
interface ToolPartLike {
  type: string
  tool?: string
  state?: {
    status?: string
    input?: Record<string, unknown>
    output?: string
    error?: string
    metadata?: Record<string, unknown>
    time?: { start?: number; end?: number }
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** 从会话消息的 parts 里提取工具执行记录。 */
export function harvestToolExecutions(parts: readonly ToolPartLike[]): ToolExecution[] {
  const out: ToolExecution[] = []
  for (const part of parts) {
    if (part.type !== "tool" || !part.tool) continue
    const state = part.state
    if (!state || (state.status !== "completed" && state.status !== "error")) continue
    const input = state.input ?? {}
    const metadata = state.metadata ?? {}
    const exitRaw = metadata["exit"]
    const exitCode = typeof exitRaw === "number" ? exitRaw : undefined
    // 成功判定：完成 + 有退出码时必须为 0。退出码由 shell 工具记录，不是代理说了算。
    const ok = state.status === "completed" && (exitCode === undefined || exitCode === 0)
    out.push({
      tool: part.tool,
      ok,
      command: str(input["command"]),
      target: str(input["url"]) ?? str(input["query"]),
      exitCode,
      startedAt: state.time?.start ?? 0,
      endedAt: state.time?.end ?? state.time?.start ?? 0,
      outputExcerpt: (state.output ?? state.error ?? "").slice(0, 2000),
    })
  }
  return out
}

/** 是否存在指定工具的成功调用。 */
export function hasSuccessfulExecution(executions: readonly ToolExecution[], tools: readonly string[]): boolean {
  const wanted = new Set(tools)
  return executions.some((execution) => execution.ok && wanted.has(execution.tool))
}

function normalize(p: string) {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

/**
 * 命令文本是否直接指向某个声明产物（判据①）。
 * 同时匹配完整相对路径和基名——`pytest tests/test_csv.py` 与 `pytest test_csv.py` 都算。
 */
function commandReferencesOutput(command: string, outputs: readonly string[]): boolean {
  const haystack = normalize(command)
  return outputs.some((raw) => {
    const rel = normalize(raw)
    if (!rel) return false
    if (haystack.includes(rel)) return true
    const base = rel.split("/").pop()
    return base !== undefined && base.length > 2 && haystack.includes(base)
  })
}

/** 产物在磁盘上的最后修改时间（取声明产物里最新的一个）。缺失文件忽略。 */
function latestOutputMtime(worktree: string, outputs: readonly string[]): number | undefined {
  let latest: number | undefined
  for (const raw of outputs) {
    const absolute = path.join(worktree, normalize(raw))
    try {
      const stat = fs.statSync(absolute)
      const mtime = stat.mtimeMs
      if (latest === undefined || mtime > latest) latest = mtime
    } catch {
      /* 产物不存在：由 Gate A 负责，这里忽略 */
    }
  }
  return latest
}

export interface CoverageResult {
  ok: boolean
  /** 命中的判据，用于门禁说明与审计。 */
  via?: "command_references_output" | "declared_verifier" | "ran_after_outputs_changed"
  reason?: string
}

export interface CoverageOptions {
  worktree: string
  outputs: readonly string[]
  /** 任务/仓库声明的验证器命令前缀（如 ["bun test", "pytest"]）。命中即视为覆盖变更集。 */
  verifiers?: readonly string[]
}

/**
 * 判定"验证命令是否覆盖了产物"。
 *
 * 不能只用"命令或输出里提到了文件名"这一条：
 * - 假阳性：`echo "src/foo.ts verified"` 也能满足字面规则；
 * - 假阴性：`bun test` / `bun typecheck` 正常通过时根本不会输出产物文件名，反被误拒。
 * 因此接受多条判据，任一成立即算覆盖，其中"执行发生在产物最后一次修改之后"最难伪造——
 * 它比对的是时间戳，不是文本。
 */
export function verificationCoversOutputs(
  executions: readonly ToolExecution[],
  options: CoverageOptions,
): CoverageResult {
  const successful = executions.filter((execution) => execution.ok && execution.command !== undefined)
  if (successful.length === 0) {
    return { ok: false, reason: "没有任何成功的命令执行记录" }
  }
  // 声明为空 = 本任务不产出项目文件：有成功执行即可
  if (options.outputs.length === 0) return { ok: true, via: "declared_verifier" }

  for (const execution of successful) {
    if (commandReferencesOutput(execution.command!, options.outputs)) {
      return { ok: true, via: "command_references_output" }
    }
  }
  const verifiers = options.verifiers ?? []
  if (verifiers.length > 0) {
    for (const execution of successful) {
      const command = execution.command!.toLowerCase()
      if (verifiers.some((verifier) => command.includes(verifier.toLowerCase()))) {
        return { ok: true, via: "declared_verifier" }
      }
    }
  }
  // 判据④：产物写完之后确实跑过东西（时间戳，不可用文本伪造）
  const mtime = latestOutputMtime(options.worktree, options.outputs)
  if (mtime !== undefined && successful.some((execution) => execution.endedAt >= mtime)) {
    return { ok: true, via: "ran_after_outputs_changed" }
  }
  return {
    ok: false,
    reason: "有成功执行，但没有一条覆盖本任务产物（命令未指向产物、非声明验证器、且都发生在产物最后修改之前）",
  }
}

/**
 * 结构化执行证据落盘。**刻意不写进 evidence/ 目录**：那里放的是代理自己撰写的说明材料，
 * 且现有门禁靠"evidence/ 非空"判定——自动往里写文件会让那条门禁失效。
 * 运行时事实单独存放，与代理自述物理隔离。
 */
export function toolCallsPath(executionDir: string, taskID: string, role: string): string {
  return path.join(executionDir, "artifacts", taskID, "tool-calls", `${role}.json`)
}

export function persistToolExecutions(input: {
  executionDir: string
  taskID: string
  role: string
  executionID: string
  dispatchKey: string
  sessionID: string
  executions: readonly ToolExecution[]
}): void {
  const file = toolCallsPath(input.executionDir, input.taskID, input.role)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        schema_version: 1,
        execution_id: input.executionID,
        task_id: input.taskID,
        dispatch_key: input.dispatchKey,
        session_id: input.sessionID,
        role: input.role,
        recorded_at: new Date().toISOString(),
        executions: input.executions,
      },
      null,
      2,
    ),
    "utf-8",
  )
}

export function readToolExecutions(executionDir: string, taskID: string, role: string): ToolExecution[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(toolCallsPath(executionDir, taskID, role), "utf-8"))
    return Array.isArray(parsed?.executions) ? (parsed.executions as ToolExecution[]) : []
  } catch {
    return []
  }
}

export * as CoordinatorEvidence from "./coordinator-evidence"
