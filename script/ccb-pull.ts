#!/usr/bin/env bun
/**
 * 从 vendor/ccb 按需拉取 UI 代码到 packages/tui/src-ccb。
 *
 * vendor/ccb 是只读上游镜像；本脚本沿 import 闭包把需要的文件复制成工作副本，
 * 在 STUB 边界处停止遍历（那些模块由 src-ccb/_stub 手写实现接 Stodex 数据源）。
 *
 *   bun script/ccb-pull.ts --dry components/messages/AssistantTextMessage.tsx
 *   bun script/ccb-pull.ts components/StructuredDiff.tsx components/Markdown.tsx
 */
import { existsSync, mkdirSync, copyFileSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const REPO = resolve(import.meta.dir, "..")
const VENDOR = join(REPO, "vendor/ccb/src").replaceAll("\\", "/")
const WORK = join(REPO, "packages/tui/src-ccb").replaceAll("\\", "/")

/** 在这些前缀处停止遍历 —— 由 src-ccb/_stub 提供 Stodex 侧实现。 */
const STUB_PREFIXES = [
  // UI 与业务的真正分界线：ccb 的工具/消息模型，由适配层换成 Stodex 的
  "Tool.ts",
  "utils/messages",
  "services/analytics",
  "state/AppState",
  "context/notifications",
  "utils/log",
  "utils/debug",
  "utils/config",
  "utils/settings",
  "utils/theme",
]

const EXTS = [".ts", ".tsx", ".js", ".jsx"]

function resolveSpec(spec: string, fromFile: string): string | null {
  let base: string
  if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec)
  else if (spec.startsWith("src/")) base = join(VENDOR, spec.slice(4))
  else return null
  base = base.replaceAll("\\", "/")
  const candidates: string[] = []
  if (/\.(js|jsx)$/.test(base)) {
    candidates.push(base.replace(/\.jsx?$/, ".ts"), base.replace(/\.jsx?$/, ".tsx"))
  }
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

function stubbed(vendorRelative: string) {
  if (all) return undefined
  return STUB_PREFIXES.find((prefix) => vendorRelative.startsWith(prefix))
}

const args = process.argv.slice(2)
const dry = args.includes("--dry")
/** 全量模式：不在任何边界停下（ccb 的依赖图是强连通泥球，没有小割集，只能整体搬） */
const all = args.includes("--all")
const why = args.find((arg) => arg.startsWith("--why="))?.slice("--why=".length)
let entries = args.filter((arg) => !arg.startsWith("--"))
if (entries.some((entry) => entry.includes("*"))) {
  const expanded: string[] = []
  for (const entry of entries) {
    if (!entry.includes("*")) {
      expanded.push(entry)
      continue
    }
    const glob = new Bun.Glob(entry)
    for (const hit of glob.scanSync({ cwd: VENDOR })) expanded.push(hit.replaceAll("\\", "/"))
  }
  entries = expanded
}
if (entries.length === 0) {
  console.error("usage: bun script/ccb-pull.ts [--dry] <path-under-vendor/ccb/src> ...")
  process.exit(1)
}

const IMPORT_RE = /(?:from\s+|import\s+|require\()\s*['"]([^'"]+)['"]/g
const pulled = new Set<string>()
const parent = new Map<string, string>()
const skipped = new Map<string, Set<string>>()
const external = new Map<string, number>()
const unresolved = new Map<string, Set<string>>()
const queue: string[] = []

for (const entry of entries) {
  const start = resolveSpec("src/" + entry.replace(/^src\//, ""), VENDOR + "/x.ts")
  if (!start) {
    console.error(`entry not found in vendor: ${entry}`)
    process.exit(1)
  }
  queue.push(start)
}

while (queue.length > 0) {
  const file = queue.shift()!
  if (pulled.has(file)) continue
  const rel = relative(VENDOR, file).replaceAll("\\", "/")
  const stub = stubbed(rel)
  if (stub) {
    if (!skipped.has(stub)) skipped.set(stub, new Set())
    skipped.get(stub)!.add(rel)
    continue
  }
  pulled.add(file)
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    continue
  }
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1]!
    if (!spec.startsWith(".") && !spec.startsWith("src/")) {
      const key = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!
      external.set(key, (external.get(key) ?? 0) + 1)
      continue
    }
    const target = resolveSpec(spec, file)
    if (!target) {
      if (!unresolved.has(spec)) unresolved.set(spec, new Set())
      unresolved.get(spec)!.add(rel)
      continue
    }
    if (!pulled.has(target)) {
      if (!parent.has(target)) parent.set(target, file)
      queue.push(target)
    }
  }
}

if (why) {
  const hit = [...pulled].find((file) => relative(VENDOR, file).replaceAll("\\", "/").includes(why))
  console.log(`\n--- why "${why}" ---`)
  if (!hit) console.log("  not in closure")
  else {
    const chain: string[] = []
    for (let cur: string | undefined = hit; cur; cur = parent.get(cur)) {
      chain.unshift(relative(VENDOR, cur).replaceAll("\\", "/"))
    }
    chain.forEach((step, i) => console.log(`  ${"  ".repeat(i)}${i > 0 ? "└─ " : ""}${step}`))
  }
}

let bytes = 0
const byDir = new Map<string, { n: number; b: number }>()
for (const file of pulled) {
  const size = statSync(file).size
  bytes += size
  const rel = relative(VENDOR, file).replaceAll("\\", "/")
  const key = rel.split("/").slice(0, 2).join("/")
  const cur = byDir.get(key) ?? { n: 0, b: 0 }
  cur.n++
  cur.b += size
  byDir.set(key, cur)
}

console.log(`${dry ? "[dry] would pull" : "pulled"} ${pulled.size} files, ${(bytes / 1024).toFixed(0)} KB`)
console.log("\n--- by directory ---")
for (const [dir, v] of [...byDir.entries()].sort((a, b) => b[1].b - a[1].b)) {
  console.log(`  ${dir.padEnd(30)} ${String(v.n).padStart(4)} files  ${(v.b / 1024).toFixed(0)} KB`)
}

console.log(`\n--- stub boundaries hit (${[...skipped.values()].reduce((n, s) => n + s.size, 0)} modules) ---`)
for (const [prefix, mods] of [...skipped.entries()].sort((a, b) => b[1].size - a[1].size)) {
  console.log(`  ${prefix.padEnd(30)} ${mods.size} module(s)`)
  for (const m of [...mods].sort().slice(0, 6)) console.log(`      ${m}`)
}

console.log(`\n--- external packages (${external.size}) ---`)
for (const [pkg, n] of [...external.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${pkg.padEnd(40)} ${n}`)
}

if (unresolved.size > 0) {
  console.log(`\n--- unresolved (${unresolved.size}) ---`)
  for (const [spec, from] of unresolved) console.log(`  ${spec}  <- ${[...from].slice(0, 3).join(", ")}`)
}

if (!dry) {
  for (const file of pulled) {
    const rel = relative(VENDOR, file).replaceAll("\\", "/")
    const dest = join(WORK, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(file, dest)
  }
  console.log(`\nwrote to ${relative(REPO, WORK).replaceAll("\\", "/")}`)
}
