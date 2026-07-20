import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import type { CoordinatorExecution } from "./coordinator-state"

/**
 * 直接工作区（去沙箱化）：worker/reviewer 在项目真实路径上干活，协调器负责
 * 「派发前快照 → 失败精确回滚」。这替代了原先「每个 attempt 一个隔离目录」的做法。
 *
 * 快照范围来自任务声明的 outputs（见 TaskGraphTask.outputs），因此是**有界**的：
 * 不复制整个项目，git / 非 git 项目一视同仁。
 */

export interface OutputSnapshotEntry {
  /** 相对项目根的路径（已归一化为 / 分隔） */
  path: string
  /** 快照时该文件是否存在；false 表示回滚时应删除它 */
  existed: boolean
  sha256?: string
  size?: number
}

export interface OutputSnapshot {
  task_id: string
  attempt: string
  captured_at: number
  entries: OutputSnapshotEntry[]
}

const MANIFEST = "snapshot.json"
const FILES = "files"

function snapshotRoot(execution: CoordinatorExecution, taskID: string, attempt: string) {
  return path.join(execution.directory, "snapshots", taskID, attempt)
}

function contains(parent: string, target: string) {
  const rel = path.relative(path.resolve(parent), path.resolve(target))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** 快照/回滚只允许作用于项目内、且不在 .stodex 内的真实文件。 */
function assertProjectPath(worktree: string, target: string) {
  if (!contains(worktree, target)) throw new Error(`Snapshot path escaped the project: ${target}`)
  if (contains(path.join(worktree, ".stodex"), target)) {
    throw new Error(`Snapshot path may not point inside .stodex: ${target}`)
  }
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error(`Snapshot refuses symbolic links: ${target}`)
  }
}

function walk(directory: string, worktree: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) return []
    if (entry.isDirectory()) return walk(target, worktree)
    if (!entry.isFile()) return []
    return [path.relative(worktree, target).replaceAll("\\", "/")]
  })
}

/**
 * 把任务声明的 outputs 展开成**具体文件列表**（相对项目根）。
 * 以 `/` 结尾的条目视为目录前缀，展开该目录下现存的全部文件；
 * 目录当前为空/不存在也保留前缀本身，供回滚时判定"本次新建的文件要删掉"。
 */
export function expandOutputs(worktree: string, outputs: string[]): { files: string[]; prefixes: string[] } {
  const files = new Set<string>()
  const prefixes: string[] = []
  for (const raw of outputs) {
    const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "")
    if (normalized.endsWith("/")) {
      const prefix = normalized.replace(/\/+$/, "")
      prefixes.push(prefix)
      const absolute = path.join(worktree, prefix)
      assertProjectPath(worktree, absolute)
      for (const file of walk(absolute, worktree)) files.add(file)
      continue
    }
    assertProjectPath(worktree, path.join(worktree, normalized))
    files.add(normalized)
  }
  return { files: [...files].sort(), prefixes }
}

/** 派发前调用：把声明的 outputs 当前状态存下来，供失败时精确回滚。 */
export function captureOutputSnapshot(input: {
  execution: CoordinatorExecution
  worktree: string
  task_id: string
  attempt: string
  outputs: string[]
}): OutputSnapshot {
  const { execution, worktree, task_id, attempt, outputs } = input
  const { files, prefixes } = expandOutputs(worktree, outputs)
  const root = snapshotRoot(execution, task_id, attempt)
  const entries: OutputSnapshotEntry[] = []

  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, FILES), { recursive: true })

  for (const rel of files) {
    const absolute = path.join(worktree, rel)
    assertProjectPath(worktree, absolute)
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      entries.push({ path: rel, existed: false })
      continue
    }
    const content = fs.readFileSync(absolute)
    const target = path.join(root, FILES, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    entries.push({
      path: rel,
      existed: true,
      sha256: createHash("sha256").update(content).digest("hex"),
      size: content.length,
    })
  }

  const snapshot: OutputSnapshot = { task_id, attempt, captured_at: Date.now(), entries }
  // 目录前缀单独记下来：回滚时要把本次新增进该目录的文件一并删除
  fs.writeFileSync(path.join(root, MANIFEST), JSON.stringify({ ...snapshot, prefixes }, null, 2))
  return snapshot
}

export function readOutputSnapshot(
  execution: CoordinatorExecution,
  taskID: string,
  attempt: string,
): (OutputSnapshot & { prefixes?: string[] }) | undefined {
  const manifest = path.join(snapshotRoot(execution, taskID, attempt), MANIFEST)
  if (!fs.existsSync(manifest)) return undefined
  try {
    return JSON.parse(fs.readFileSync(manifest, "utf-8"))
  } catch {
    return undefined
  }
}

/**
 * 失败 / 重试时调用：把声明的 outputs 还原到派发前的样子。
 * 原本存在的还原内容；原本不存在的删除；目录前缀下本次新增的文件一并删除。
 */
export function restoreOutputSnapshot(input: {
  execution: CoordinatorExecution
  worktree: string
  task_id: string
  attempt: string
}): { restored: number; removed: number } | undefined {
  const { execution, worktree, task_id, attempt } = input
  const snapshot = readOutputSnapshot(execution, task_id, attempt)
  if (!snapshot) return undefined
  const root = snapshotRoot(execution, task_id, attempt)
  let restored = 0
  let removed = 0

  const known = new Set(snapshot.entries.map((entry) => entry.path))
  for (const entry of snapshot.entries) {
    const absolute = path.join(worktree, entry.path)
    assertProjectPath(worktree, absolute)
    if (!entry.existed) {
      if (fs.existsSync(absolute)) {
        fs.rmSync(absolute, { force: true })
        removed++
      }
      continue
    }
    const stored = path.join(root, FILES, entry.path)
    if (!fs.existsSync(stored)) continue
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    fs.writeFileSync(absolute, fs.readFileSync(stored))
    restored++
  }

  // 目录前缀：本次新增到该目录、但不在快照清单里的文件，属于这次尝试的产物，回滚时删除
  for (const prefix of snapshot.prefixes ?? []) {
    const absolute = path.join(worktree, prefix)
    if (!fs.existsSync(absolute)) continue
    assertProjectPath(worktree, absolute)
    for (const rel of walk(absolute, worktree)) {
      if (known.has(rel)) continue
      fs.rmSync(path.join(worktree, rel), { force: true })
      removed++
    }
  }
  return { restored, removed }
}

/**
 * 完成时调用：校验任务是否真的产出了声明的文件。
 * 这是 outputs 契约的机制闸门——不再是"worker 说完成就算完成"。
 */
export function verifyDeclaredOutputs(
  worktree: string,
  outputs: string[],
): { ok: true } | { ok: false; missing: string[] } {
  const missing: string[] = []
  for (const raw of outputs) {
    const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "")
    const absolute = path.join(worktree, normalized.replace(/\/+$/, ""))
    if (normalized.endsWith("/")) {
      if (!fs.existsSync(absolute) || walk(absolute, worktree).length === 0) missing.push(raw)
      continue
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) missing.push(raw)
  }
  return missing.length === 0 ? { ok: true } : { ok: false, missing }
}

/** 并发冲突检测：两个任务的 outputs 是否有文件级重叠（重叠则不可同时派发）。 */
export function outputsOverlap(a: string[], b: string[]): string[] {
  const norm = (s: string) => s.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
  const isPrefix = (s: string) => s.replaceAll("\\", "/").endsWith("/")
  const overlaps: string[] = []
  for (const left of a) {
    for (const right of b) {
      const l = norm(left)
      const r = norm(right)
      if (l === r) {
        overlaps.push(l)
        continue
      }
      if (isPrefix(left) && (r === l || r.startsWith(`${l}/`))) overlaps.push(r)
      else if (isPrefix(right) && (l === r || l.startsWith(`${r}/`))) overlaps.push(l)
    }
  }
  return [...new Set(overlaps)]
}
