import fs from "fs"
import path from "path"
import { createHash } from "crypto"

/**
 * 直接工作区：worker/reviewer 在项目真实路径上干活，每次修改直接落项目、就地覆盖。
 * 没有 attempt、没有快照/回滚——git 是安全网（和 Claude Code / Codex 一致）。
 *
 * 本模块只提供 outputs 产出契约的三个纯函数：展开、完成校验、并发冲突检测。
 */

function contains(parent: string, target: string) {
  const rel = path.relative(path.resolve(parent), path.resolve(target))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** 产出路径只允许落在项目内、且不在 .stodex 内。 */
function assertProjectPath(worktree: string, target: string) {
  if (!contains(worktree, target)) throw new Error(`Output path escaped the project: ${target}`)
  if (contains(path.join(worktree, ".stodex"), target)) {
    throw new Error(`Output path may not point inside .stodex: ${target}`)
  }
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error(`Output refuses symbolic links: ${target}`)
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
 * 以 `/` 结尾的条目视为目录前缀，展开该目录下现存的全部文件。
 */
export function expandOutputs(worktree: string, outputs: string[]): string[] {
  const files = new Set<string>()
  for (const raw of outputs) {
    const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "")
    if (normalized.endsWith("/")) {
      const prefix = normalized.replace(/\/+$/, "")
      const absolute = path.join(worktree, prefix)
      assertProjectPath(worktree, absolute)
      for (const file of walk(absolute, worktree)) files.add(file)
      continue
    }
    assertProjectPath(worktree, path.join(worktree, normalized))
    files.add(normalized)
  }
  return [...files].sort()
}

/**
 * 完成闸门：声明的 outputs 必须真的出现在项目里。
 * 这是 outputs 契约的机制兑现——不再是"worker 说完成就算完成"。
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

/**
 * 派发前抓一份产物基线（路径 → 内容哈希）。只记录**当前已存在**的文件。
 *
 * 为什么需要：只查"文件存在"的完成闸门，无法区分"本轮真的产出了东西"和
 * "这文件本来就在、worker 一个字没动"。后者会让任务凭既有文件蒙混通过。
 */
export function captureOutputBaseline(worktree: string, outputs: string[]): Record<string, string> {
  const baseline: Record<string, string> = {}
  for (const rel of expandOutputs(worktree, outputs)) {
    const absolute = path.join(worktree, rel)
    try {
      const stat = fs.lstatSync(absolute)
      if (!stat.isFile() || stat.isSymbolicLink()) continue
      baseline[rel] = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex")
    } catch {
      /* 不存在 = 不入基线；完成时出现即视为新增 */
    }
  }
  return baseline
}

/**
 * 相对基线是否真的产生了变化：任一声明产物为新增或内容改变即算。
 * 全部原封不动 → 本轮没干活（除非任务显式声明沿用既有产物）。
 */
export function outputsChangedSinceBaseline(
  worktree: string,
  outputs: string[],
  baseline: Record<string, string> | undefined,
): { changed: true } | { changed: false; unchanged: string[] } {
  if (baseline === undefined) return { changed: true } // 无基线（老实例/迁移）→ 不判死
  const current = expandOutputs(worktree, outputs)
  const unchanged: string[] = []
  for (const rel of current) {
    const absolute = path.join(worktree, rel)
    let hash: string | undefined
    try {
      const stat = fs.lstatSync(absolute)
      if (stat.isFile() && !stat.isSymbolicLink()) {
        hash = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex")
      }
    } catch {
      continue
    }
    if (hash === undefined) continue
    if (baseline[rel] === undefined || baseline[rel] !== hash) return { changed: true }
    unchanged.push(rel)
  }
  return unchanged.length > 0 ? { changed: false, unchanged } : { changed: true }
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
