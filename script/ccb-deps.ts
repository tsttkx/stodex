#!/usr/bin/env bun
/**
 * 扫 packages/tui/src-ccb 用到的全部外部 npm 包，对照 ccb 的 package.json 取版本，
 * 与 packages/tui 现有依赖比对，输出待补清单。
 *
 *   bun script/ccb-deps.ts          # 只报告
 *   bun script/ccb-deps.ts --write  # 写进 packages/tui/package.json
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const REPO = resolve(import.meta.dir, "..")
const WORK = join(REPO, "packages/tui/src-ccb")
const TUI_PKG = join(REPO, "packages/tui/package.json")

const BUILTIN = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto",
  "dgram", "dns", "domain", "events", "fs", "http", "http2", "https", "inspector", "module", "net",
  "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline", "repl", "stream",
  "string_decoder", "sys", "timers", "tls", "tty", "url", "util", "v8", "vm", "worker_threads", "zlib",
])
/** tsconfig paths 已接管的前缀 */
const ALIASED = ["src/", "@claude-code-best/", "@ant/"]

const IMPORT_RE = /(?:from\s+|import\s+|require\()\s*['"]([^'"]+)['"]/g
const found = new Map<string, number>()

const glob = new Bun.Glob("**/*.{ts,tsx,mts,cts}")
for (const hit of glob.scanSync({ cwd: WORK })) {
  let text: string
  try {
    text = readFileSync(join(WORK, hit), "utf8")
  } catch {
    continue
  }
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1]!
    if (spec.startsWith(".")) continue
    if (spec.startsWith("bun:") || spec.startsWith("node:")) continue
    if (ALIASED.some((prefix) => spec.startsWith(prefix))) continue
    const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!
    if (BUILTIN.has(pkg)) continue
    if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(pkg)) continue // 过滤正则误匹配到的散文
    found.set(pkg, (found.get(pkg) ?? 0) + 1)
  }
}

const ccbPkg = JSON.parse(readFileSync(join(REPO, "vendor/ccb/package.json"), "utf8"))
const ccbVersions: Record<string, string> = { ...ccbPkg.dependencies, ...ccbPkg.devDependencies }
const tui = JSON.parse(readFileSync(TUI_PKG, "utf8"))
const have = new Set([...Object.keys(tui.dependencies ?? {}), ...Object.keys(tui.devDependencies ?? {})])

const missing: [string, string, number][] = []
const noVersion: [string, number][] = []
for (const [pkg, n] of [...found.entries()].sort((a, b) => b[1] - a[1])) {
  if (have.has(pkg)) continue
  const version = ccbVersions[pkg]
  if (version && !version.startsWith("workspace:")) missing.push([pkg, version, n])
  else noVersion.push([pkg, n])
}

console.log(`外部包引用 ${found.size} 个，packages/tui 已有 ${[...found.keys()].filter((p) => have.has(p)).length} 个\n`)
console.log(`=== 待补 (${missing.length}) ===`)
for (const [pkg, version, n] of missing) console.log(`  ${pkg.padEnd(36)} ${version.padEnd(14)} ${n} 处引用`)
if (noVersion.length > 0) {
  console.log(`\n=== ccb 里也没有声明版本 (${noVersion.length}) ===`)
  for (const [pkg, n] of noVersion) console.log(`  ${pkg.padEnd(36)} ${n} 处引用`)
}

if (process.argv.includes("--write")) {
  tui.dependencies ??= {}
  for (const [pkg, version] of missing) tui.dependencies[pkg] = version
  tui.dependencies = Object.fromEntries(Object.entries(tui.dependencies).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(TUI_PKG, JSON.stringify(tui, null, 2) + "\n")
  console.log(`\n已写入 ${missing.length} 个依赖到 packages/tui/package.json`)
}
