#!/usr/bin/env bun
/**
 * 算 ccb UI 的最小割集：哪几个模块设为 stub 边界，能让 UI 闭包坍缩到可移植的规模。
 *
 * ccb 的 utils 层是强连通泥球（constants/figures.ts 都能连到 services/mcp），
 * 逐个打桩靠猜不可行。这里把 import 图建出来，贪心找每轮收益最大的切点。
 *
 *   bun script/ccb-cut.ts [--rounds=12] [--target=150]
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const REPO = resolve(import.meta.dir, "..")
const VENDOR = join(REPO, "vendor/ccb/src").replaceAll("\\", "/")

/** 代表性 UI 入口 —— 覆盖消息渲染、权限、输入、选择器 */
const ENTRIES = [
  "components/Message.tsx",
  "components/Markdown.tsx",
  "components/StructuredDiff.tsx",
  "components/messages/AssistantTextMessage.tsx",
  "components/permissions/PermissionDialog.tsx",
  "components/PromptInput/PromptInput.tsx",
  "components/CustomSelect/select.tsx",
  "components/Spinner.tsx",
]

/** 这些是要移植的 UI 本体，永远不能当切点 */
const PROTECTED = ["components/", "screens/", "hooks/", "vim/", "keybindings/"]

const EXTS = [".ts", ".tsx", ".js", ".jsx"]
const IMPORT_RE = /(?:from\s+|import\s+|require\()\s*['"]([^'"]+)['"]/g

function resolveSpec(spec: string, fromFile: string): string | null {
  let base: string
  if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec)
  else if (spec.startsWith("src/")) base = join(VENDOR, spec.slice(4))
  else return null
  base = base.replaceAll("\\", "/")
  const candidates: string[] = []
  if (/\.(js|jsx)$/.test(base)) candidates.push(base.replace(/\.jsx?$/, ".ts"), base.replace(/\.jsx?$/, ".tsx"))
  for (const ext of EXTS) candidates.push(base + ext)
  candidates.push(base)
  for (const ext of EXTS) candidates.push(join(base, "index" + ext).replaceAll("\\", "/"))
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return null
}

// ---- 建图（每个文件只读一次）----
const graph = new Map<string, string[]>()
const size = new Map<string, number>()
function build(file: string) {
  if (graph.has(file)) return
  graph.set(file, [])
  try {
    size.set(file, statSync(file).size)
  } catch {
    size.set(file, 0)
  }
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return
  }
  const deps: string[] = []
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1]!
    if (!spec.startsWith(".") && !spec.startsWith("src/")) continue
    const target = resolveSpec(spec, file)
    if (target) deps.push(target)
  }
  graph.set(file, deps)
  for (const dep of deps) build(dep)
}

const roots: string[] = []
for (const entry of ENTRIES) {
  const file = join(VENDOR, entry).replaceAll("\\", "/")
  if (!existsSync(file)) {
    console.error(`missing entry: ${entry}`)
    process.exit(1)
  }
  roots.push(file)
  build(file)
}
console.log(`graph: ${graph.size} modules\n`)

const rel = (file: string) => relative(VENDOR, file).replaceAll("\\", "/")
const protectedFile = (file: string) => PROTECTED.some((p) => rel(file).startsWith(p))

function closure(cut: Set<string>) {
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file) || cut.has(file)) continue
    seen.add(file)
    for (const dep of graph.get(file) ?? []) if (!seen.has(dep) && !cut.has(dep)) queue.push(dep)
  }
  return seen
}

const rounds = Number(process.argv.find((a) => a.startsWith("--rounds="))?.slice(9) ?? 12)
const target = Number(process.argv.find((a) => a.startsWith("--target="))?.slice(9) ?? 150)

const cut = new Set<string>()
let current = closure(cut)
console.log(`baseline closure: ${current.size} modules, ${(sum(current) / 1024).toFixed(0)} KB\n`)

for (let round = 1; round <= rounds; round++) {
  let best: { file: string; size: number } | null = null
  for (const candidate of current) {
    if (protectedFile(candidate) || roots.includes(candidate)) continue
    cut.add(candidate)
    const next = closure(cut)
    cut.delete(candidate)
    if (!best || next.size < best.size) best = { file: candidate, size: next.size }
  }
  if (!best) break
  const before = current.size
  cut.add(best.file)
  current = closure(cut)
  console.log(
    `#${String(round).padStart(2)}  cut ${rel(best.file).padEnd(40)} ${before} → ${current.size}  (-${before - current.size})`,
  )
  if (current.size <= target) break
}

function sum(files: Set<string>) {
  let total = 0
  for (const file of files) total += size.get(file) ?? 0
  return total
}

console.log(`\n=== 割集 (${cut.size}) ===`)
for (const file of cut) console.log(`  ${rel(file)}`)

console.log(`\n=== 剩余闭包: ${current.size} modules, ${(sum(current) / 1024).toFixed(0)} KB ===`)
const byDir = new Map<string, number>()
for (const file of current) {
  const key = rel(file).split("/").slice(0, 2).join("/")
  byDir.set(key, (byDir.get(key) ?? 0) + 1)
}
for (const [dir, n] of [...byDir.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
  console.log(`  ${dir.padEnd(38)} ${n}`)
}
