import fs from "fs"
import path from "path"
import { createHash } from "crypto"
import { Glob } from "@stodex-ai/core/util/glob"
import { globIterateSync } from "glob"

/** Task-owned durable reports are separate from scheduler state, evidence and scratch. */
export function artifactOutputDirectory(executionDirectory: string, taskID: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(taskID) || taskID.includes("..")) throw new Error("Invalid artifact task ID")
  const root = path.resolve(executionDirectory, "artifacts", taskID, "deliverables")
  const parents = [executionDirectory, path.join(executionDirectory, "artifacts"), path.dirname(root), root]
  if (parents.some((entry) => fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Error("Artifact outputs refuse symbolic links")
  }
  return root
}

export function artifactOutputPaths(projectDirectory: string, executionDirectory: string, taskID: string, outputs: string[], options: { limit?: number; existingOnly?: boolean } = {}) {
  const root = artifactOutputDirectory(executionDirectory, taskID)
  return expandOutputs(root, outputs, options).map((file) => path.relative(projectDirectory, path.join(root, file)).replaceAll("\\", "/"))
}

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
  for (const segment of path
    .relative(path.resolve(worktree), target)
    .split(path.sep)
    .reduce<string[]>((parents, part) => {
      return [...parents, path.join(parents.at(-1) ?? path.resolve(worktree), part)]
    }, [])) {
    if (fs.lstatSync(segment, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Output refuses symbolic links: ${segment}`)
    }
  }
}

function walk(directory: string, worktree: string, limit = Infinity): string[] {
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return []
  const result: string[] = []
  const handle = fs.opendirSync(directory)
  try {
    for (let entry = handle.readSync(); entry && result.length < limit; entry = handle.readSync()) {
      const target = path.join(directory, entry.name)
      if (contains(path.join(worktree, ".stodex"), target) || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) result.push(...walk(target, worktree, limit - result.length))
      if (entry.isFile()) result.push(path.relative(worktree, target).replaceAll("\\", "/"))
    }
    return result
  } finally {
    handle.closeSync()
  }
}

/**
 * 把任务声明的 outputs 展开成**具体文件列表**（相对项目根）。
 * 以 `/` 结尾的条目视为目录前缀，展开该目录下现存的全部文件。
 * 通配声明展开为匹配的项目文件；空匹配保持为空，不能作为已完成产出。
 */
export function expandOutputs(
  worktree: string,
  outputs: string[],
  options: { limit?: number; existingOnly?: boolean } = {},
): string[] {
  const limit = options.limit ?? Infinity
  const files = new Set<string>()
  for (const raw of outputs) {
    if (files.size >= limit) break
    // Ask for the full limit since declarations can overlap paths already seen.
    for (const file of expandOutput(worktree, raw, limit)) {
      if (options.existingOnly && !fs.statSync(path.join(worktree, file), { throwIfNoEntry: false })?.isFile()) continue
      files.add(file)
      if (files.size >= limit) break
    }
  }
  return [...files].sort()
}

function expandOutput(worktree: string, raw: string, limit = Infinity): string[] {
  const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "")
  const directory = /[/\\]$/.test(raw)
  // Reject traversal before scanning: brace/extglob alternatives must not escape either.
  if (/^(?:\/|[a-z]:)/i.test(normalized) || /(^|[/({,|])\.\.(?=[/)},|]|$)/.test(normalized)) {
    throw new Error(`Output path escaped the project: ${raw}`)
  }
  const absolute = path.resolve(worktree, normalized.replace(/\/+$/, ""))
  assertProjectPath(worktree, absolute)
  if (!/[*?\[\]{}()]/.test(normalized)) {
    return directory ? walk(absolute, worktree, limit) : [normalized]
  }
  // Context sampling must stop the traversal, not slice an already completed scan.
  // Use the same glob engine so braces, extglobs and platform matching stay intact.
  const matches = Number.isFinite(limit)
    ? globIterateSync(directory ? `${normalized}**/*` : normalized, {
        cwd: worktree,
        dot: true,
        follow: false,
        nodir: true,
        ignore: ".stodex/**",
      })
    : Glob.scanSync(directory ? `${normalized}**/*` : normalized, {
        cwd: worktree,
        dot: true,
        symlink: false,
      })
  const files: string[] = []
  for (const match of matches) {
    const target = path.resolve(worktree, match)
    if (contains(path.join(worktree, ".stodex"), target)) continue
    assertProjectPath(worktree, target)
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) continue
    files.push(path.relative(worktree, target).replaceAll("\\", "/"))
    if (files.length >= limit) break
  }
  return files
}

/**
 * 完成闸门：声明的 outputs 必须真的出现在项目里。
 * 这是 outputs 契约的机制兑现——不再是"worker 说完成就算完成"。
 */
export function verifyDeclaredOutputs(
  worktree: string,
  outputs: string[],
): { ok: true } | { ok: false; missing: string[] } {
  const missing = outputs.filter((raw) => {
    const files = expandOutput(worktree, raw)
    return (
      files.length === 0 ||
      files.some((file) => !fs.statSync(path.join(worktree, file), { throwIfNoEntry: false })?.isFile())
    )
  })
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
      else if (/[*?\[\]{}()]/.test(l) || /[*?\[\]{}()]/.test(r)) {
        const lp = isPrefix(left) ? `${l}/**/*` : l
        const rp = isPrefix(right) ? `${r}/**/*` : r
        if (Glob.match(lp, r) || Glob.match(rp, l) || patternsMayOverlap(lp, rp)) overlaps.push(r)
      }
    }
  }
  return [...new Set(overlaps)]
}

// Output files may not exist yet. For two patterns, retain a conflict unless their
// fixed prefixes or suffixes prove them disjoint; scanning only existing files
// would let concurrent workers create the same new file.
function patternsMayOverlap(left: string, right: string) {
  if (!/[*?\[\]{}()]/.test(left) || !/[*?\[\]{}()]/.test(right)) return false
  const lp = left.split(/[*?\[\]{}()!+@]/, 1)[0]!
  const rp = right.split(/[*?\[\]{}()!+@]/, 1)[0]!
  if (!lp.startsWith(rp) && !rp.startsWith(lp)) return false
  const ls = left.split(/[*?\[\]{}()]/).at(-1)!
  const rs = right.split(/[*?\[\]{}()]/).at(-1)!
  return ls.endsWith(rs) || rs.endsWith(ls)
}
