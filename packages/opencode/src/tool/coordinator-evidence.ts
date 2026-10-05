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
import { PathContainment } from "@opencode-ai/core/util/path-containment"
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
  /** 本次工具调用直接写入的项目内路径；相对项目根，不含执行实例内部文件。 */
  writes?: string[]
  /** shell 的结构化调用事实；完整保留在本地证据，不进入 Reviewer Capsule。 */
  invocations?: Array<{ command: string; cwd: string }>
}

export interface ToolExecutionIdentity {
  executionID: string
  dispatchKey: string
  jobID: string
  specHash?: string
}

export interface HarvestToolExecutionOptions {
  projectDirectory?: string
  defaultWorkdir?: string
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
export function harvestToolExecutions(
  parts: readonly ToolPartLike[],
  options: HarvestToolExecutionOptions = {},
): ToolExecution[] {
  const out: ToolExecution[] = []
  for (const part of parts) {
    if (part.type !== "tool" || !part.tool) continue
    const state = part.state
    if (!state || (state.status !== "completed" && state.status !== "error")) continue
    const input = state.input ?? {}
    const metadata = state.metadata ?? {}
    const exitRaw = metadata["exit"]
    const exitCode = typeof exitRaw === "number" ? exitRaw : undefined
    // Explicit null is a terminated shell process, not an absent exit field.
    // Keep legacy non-process tools without an exit field compatible.
    const ok = state.status === "completed" && exitRaw !== null && (exitCode === undefined || exitCode === 0)
    // Shell input may contain structured source. Prefer the command the runtime
    // actually executed; caller-provided input is not an execution receipt.
    const command =
      part.tool === ShellID.ToolID ? (str(metadata["executedCommand"]) ?? str(input["command"])) : str(input["command"])
    const cwd = str(metadata["cwd"]) ?? options.defaultWorkdir
    const writes = options.projectDirectory
      ? projectWrites(part.tool, input, metadata, command, cwd, options.projectDirectory)
      : []
    out.push({
      tool: part.tool,
      ok,
      command,
      target: str(input["url"]) ?? str(input["query"]),
      exitCode,
      startedAt: state.time?.start ?? 0,
      endedAt: state.time?.end ?? state.time?.start ?? 0,
      outputExcerpt: (state.output ?? state.error ?? "").slice(0, 2000),
      ...(writes.length > 0 ? { writes } : {}),
      ...(command && cwd ? { invocations: [{ command, cwd }] } : {}),
    })
  }
  return out
}

function projectWrites(
  tool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
  command: string | undefined,
  cwd: string | undefined,
  projectDirectory: string,
) {
  const candidates: Array<{ path: string; base: string }> = []
  if (tool === "write" || tool === "edit") {
    const file = str(input["filePath"])
    if (file) candidates.push({ path: file, base: projectDirectory })
  }
  if (tool === "apply_patch") {
    const files = metadata["files"]
    if (Array.isArray(files)) {
      files.forEach((value) => {
        if (!value || typeof value !== "object") return
        const record = value as Record<string, unknown>
        if (record["type"] === "delete") return
        const file = str(record["movePath"]) ?? str(record["filePath"])
        if (file) candidates.push({ path: file, base: projectDirectory })
      })
    }
  }
  if (tool === ShellID.ToolID && command && cwd) {
    shellWriteCandidates(command).forEach((file) => candidates.push({ path: file, base: cwd }))
  }
  return [
    ...new Set(
      candidates.flatMap((candidate) => {
        if (/[$`*?]/.test(candidate.path)) return []
        const absolute = path.resolve(candidate.base, unquote(candidate.path))
        const relative = path.relative(path.resolve(projectDirectory), absolute)
        if (!relative || !PathContainment.contains(projectDirectory, absolute)) return []
        const normalized = normalize(relative)
        if (normalized.toLowerCase() === ".stodex" || normalized.toLowerCase().startsWith(".stodex/")) return []
        return [normalized]
      }),
    ),
  ]
}

function shellWriteCandidates(command: string) {
  const redirected = commandSegments(command).flatMap((segment) =>
    [...segment.matchAll(/(?:^|[^>])>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)].flatMap((match) => {
      const target = match[1] ?? match[2] ?? match[3]
      return target ? [target] : []
    }),
  )
  const explicit = commandSegments(command).flatMap((segment) => {
    const tokens = commandTokens(segment)
    const name = executableName(tokens[0])
    const positional = tokens.slice(1).filter((token) => !token.startsWith("-"))
    if (["touch", "mkdir", "md"].includes(name)) return positional
    if (["cp", "copy", "copy-item", "mv", "move", "move-item", "ren", "rename", "rename-item"].includes(name)) {
      return positional.length > 1 ? [positional.at(-1)!] : []
    }
    if (["tee", "set-content", "add-content"].includes(name)) {
      const named = namedPath(tokens)
      return named ? [named] : positional.length > 0 ? [positional[0]!] : []
    }
    if (name === "new-item") {
      const named = namedPath(tokens)
      return named ? [named] : positional.length > 0 ? [positional.at(-1)!] : []
    }
    const output = tokens.findIndex((token) => token === "-o" || token === "--output")
    return output >= 0 && tokens[output + 1] ? [tokens[output + 1]!] : []
  })
  return [...new Set([...redirected, ...explicit])]
}

function namedPath(tokens: readonly string[]) {
  const index = tokens.findIndex((token) => ["-path", "-literalpath", "-destination"].includes(token.toLowerCase()))
  return index >= 0 ? tokens[index + 1] : undefined
}

function unquote(value: string) {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** 是否存在指定工具的成功调用。 */
export function hasSuccessfulExecution(executions: readonly ToolExecution[], tools: readonly string[]): boolean {
  const wanted = new Set(tools)
  return executions.some((execution) => execution.ok && wanted.has(execution.tool))
}

function normalize(p: string) {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function commandSegments(command: string) {
  const segments: string[] = []
  let start = 0
  let quote = ""
  for (let index = 0; index < command.length; index++) {
    const current = command[index]!
    if (quote) {
      if (current === quote && command[index - 1] !== "\\" && command[index - 1] !== "`") quote = ""
      continue
    }
    if (current === '"' || current === "'") {
      quote = current
      continue
    }
    const width = current === ";" || current === "\n" ? 1 : current === "|" || current === "&" ? 1 : 0
    if (width === 0) continue
    const segment = command.slice(start, index).trim()
    if (segment) segments.push(segment)
    if (command[index + 1] === current) index++
    start = index + 1
  }
  const tail = command.slice(start).trim()
  if (tail) segments.push(tail)
  return segments
}

function commandTokens(command: string) {
  return (command.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+/g) ?? []).map(unquote)
}

function executableName(value: string | undefined) {
  if (!value) return ""
  return (
    normalize(unquote(value))
      .split("/")
      .at(-1)
      ?.replace(/\.(?:exe|cmd|bat)$/i, "")
      .toLowerCase() ?? ""
  )
}

function meaningfulCommandTokens(command: string) {
  const tokens = commandTokens(command)
  while (tokens[0] === "&" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? "")) tokens.shift()
  const first = executableName(tokens[0])
  if (first === "env") {
    tokens.shift()
    while (tokens[0]?.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? "")) tokens.shift()
  }
  const shell = executableName(tokens[0])
  if (shell === "cmd" && tokens[1]?.toLowerCase() === "/c") tokens.splice(0, 2)
  const runtime = executableName(tokens[0])
  if (["python", "python2", "python3", "py"].includes(runtime) && tokens[1] === "-m") tokens.splice(0, 2)
  const runner = executableName(tokens[0])
  if (["npx", "bunx"].includes(runner)) tokens.shift()
  const pair = `${executableName(tokens[0])} ${(tokens[1] ?? "").toLowerCase()}`
  if (["npm exec", "pnpm exec", "yarn dlx", "uv run", "poetry run"].includes(pair)) tokens.splice(0, 2)
  if (tokens[0] === "--") tokens.shift()
  if (tokens[0]) tokens[0] = executableName(tokens[0])
  return tokens.map((token) => token.toLowerCase())
}

export function commandMatchesVerifier(command: string, verifier: string) {
  const expected = meaningfulCommandTokens(verifier)
  if (expected.length === 0) return false
  return commandSegments(command).some((segment) => {
    const actual = meaningfulCommandTokens(segment)
    return expected.every((token, index) => actual[index] === token)
  })
}

/**
 * 命令文本是否直接指向某个声明产物（判据①）。
 * 同时匹配完整相对路径和基名——`pytest tests/test_csv.py` 与 `pytest test_csv.py` 都算。
 */
function commandReferencesOutput(command: string, outputs: readonly string[]): boolean {
  const ignored = new Set([
    "echo",
    "printf",
    "write-output",
    "cat",
    "type",
    "get-content",
    "ls",
    "dir",
    "pwd",
    "touch",
    "mkdir",
    "cp",
    "copy",
    "mv",
    "move",
  ])
  if (commandSegments(command).every((segment) => ignored.has(meaningfulCommandTokens(segment)[0] ?? ""))) return false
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
  via?: "command_references_output" | "declared_verifier" | "ran_after_outputs_changed" | "successful_execution"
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
  const verifiers = options.verifiers ?? []
  if (verifiers.length > 0) {
    const matched = successful.some((execution) =>
      verifiers.some((verifier) => commandMatchesVerifier(execution.command!, verifier)),
    )
    if (matched) return { ok: true, via: "declared_verifier" }
  }
  // outputs 为空 = 本任务不产出项目文件：Gate B0 有成功执行即可，但不冒充声明 verifier。
  if (options.outputs.length === 0) return { ok: true, via: "successful_execution" }

  for (const execution of successful) {
    if (commandReferencesOutput(execution.command!, options.outputs)) {
      return { ok: true, via: "command_references_output" }
    }
  }
  // 判据④：产物写完之后确实跑过东西（时间戳，不可用文本伪造）
  const mtime = latestOutputMtime(options.worktree, options.outputs)
  if (mtime !== undefined && successful.some((execution) => execution.endedAt >= mtime)) {
    return { ok: true, via: "ran_after_outputs_changed" }
  }
  return {
    ok: false,
    reason:
      verifiers.length > 0
        ? "已声明 verifier 未匹配，且没有其他成功命令覆盖本任务产物"
        : "有成功执行，但没有一条覆盖本任务产物（命令未指向产物，且都发生在产物最后修改之前）",
  }
}

export function unexpectedProjectWrites(
  executions: readonly ToolExecution[],
  options: { projectDirectory: string; workdir: string; priorWrites?: readonly string[] },
) {
  const workdir = path.resolve(options.projectDirectory, options.workdir)
  const unexpected = [
    ...new Set(
      executions
        .flatMap((execution) => execution.writes ?? [])
        .concat(options.priorWrites ?? [])
        .map(normalize)
        .filter(Boolean)
        .filter((written) => fs.existsSync(path.join(options.projectDirectory, written)))
        .filter((written) => {
          const absolute = path.resolve(options.projectDirectory, written)
          if (PathContainment.contains(workdir, absolute)) return false
          let directory = false
          try {
            directory = fs.statSync(absolute).isDirectory()
          } catch {
            return false
          }
          if (!directory) return true
          return !PathContainment.contains(absolute, workdir)
        }),
    ),
  ]
  return { ok: unexpected.length === 0, unexpected }
}

/**
 * 结构化执行证据落盘。**刻意不写进 evidence/ 目录**：那里放的是代理自己撰写的说明材料，
 * 且现有门禁靠"evidence/ 非空"判定——自动往里写文件会让那条门禁失效。
 * 运行时事实单独存放，与代理自述物理隔离。
 */
export function toolCallsPath(executionDir: string, taskID: string, role: string, jobID: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(role)) throw new Error(`Invalid coordinator role: ${role}`)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(jobID)) throw new Error(`Invalid coordinator job ID: ${jobID}`)
  return path.join(executionDir, "artifacts", taskID, "tool-calls", role, `${jobID}.json`)
}

export function persistToolExecutions(input: {
  executionDir: string
  taskID: string
  role: string
  executionID: string
  dispatchKey: string
  jobID: string
  sessionID: string
  specHash?: string
  workdir: string
  executions: readonly ToolExecution[]
}): void {
  const file = toolCallsPath(input.executionDir, input.taskID, input.role, input.jobID)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const content = JSON.stringify(
    {
      schema_version: 2,
      execution_id: input.executionID,
      task_id: input.taskID,
      dispatch_key: input.dispatchKey,
      job_id: input.jobID,
      session_id: input.sessionID,
      role: input.role,
      spec_hash: input.specHash ?? null,
      workdir: input.workdir,
      recorded_at: new Date().toISOString(),
      executions: input.executions,
    },
    null,
    2,
  )
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, content, "utf-8")
  fs.renameSync(temporary, file)
}

export function readToolExecutions(
  executionDir: string,
  taskID: string,
  role: string,
  identity: ToolExecutionIdentity,
): ToolExecution[] {
  const current = toolCallsPath(executionDir, taskID, role, identity.jobID)
  const legacy = path.join(executionDir, "artifacts", taskID, "tool-calls", `${role}.json`)
  for (const file of [current, legacy]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>
      if (
        parsed["execution_id"] !== identity.executionID ||
        parsed["task_id"] !== taskID ||
        parsed["dispatch_key"] !== identity.dispatchKey ||
        (parsed["job_id"] ?? parsed["session_id"]) !== identity.jobID ||
        parsed["session_id"] !== identity.jobID ||
        parsed["role"] !== role ||
        (identity.specHash !== undefined && parsed["spec_hash"] !== identity.specHash) ||
        !Array.isArray(parsed["executions"])
      ) {
        continue
      }
      return parsed["executions"] as ToolExecution[]
    } catch {
      continue
    }
  }
  return []
}

export * as CoordinatorEvidence from "./coordinator-evidence"
