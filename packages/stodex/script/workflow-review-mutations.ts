import path from "node:path"
import { cp, mkdir } from "node:fs/promises"

// Verify the external oracle against a known accepted implementation and deliberately
// broken copies. These are deterministic test mutations, not real model reviews.
const source = process.argv[2]
if (!source) throw new Error("Supply an accepted benchmark workspace")
const root = path.resolve(`D:/stodex-tests/review-oracle-mutations-${Date.now()}`)
const probes = path.join(import.meta.dir, "fixtures/workflow-benchmark/csv-graph-acceptance.ts")
const mutations = [
  { name: "control", file: "", symbol: "", replacement: "" },
  {
    name: "quoted-header",
    file: "parse.ts",
    symbol: "parseStockCSV",
    replacement: `export function parseStockCSV(csv: string) { return original(csv.replace(/^"sku",available/, "sku,available")) }`,
  },
  {
    name: "exponent-accepted",
    file: "parse.ts",
    symbol: "parseStockCSV",
    replacement: `export function parseStockCSV(csv: string) { return original(csv.replace(/,1e2/g, ",100")) }`,
  },
  {
    name: "unsafe-integer-accepted",
    file: "parse.ts",
    symbol: "parseStockCSV",
    replacement: `export function parseStockCSV(csv: string) { return original(csv.replace(/9007199254740992/g, "9007199254740991")) }`,
  },
  {
    name: "unchanged-update-count",
    file: "inventory.ts",
    symbol: "importStock",
    replacement: `export function importStock(db: Parameters<typeof original>[0], csv: string) { const result = original(db, csv); return { ...result, updated: 0 } }`,
  },
  {
    name: "unrelated-stock-deleted",
    file: "inventory.ts",
    symbol: "importStock",
    replacement: `export function importStock(db: Parameters<typeof original>[0], csv: string) { const result = original(db, csv); db.run("DELETE FROM stock WHERE sku='untouched'"); return result }`,
  },
  {
    name: "partial-write-on-error",
    file: "inventory.ts",
    symbol: "importStock",
    replacement: `export function importStock(db: Parameters<typeof original>[0], csv: string) { try { return original(db, csv) } catch (error) { db.run("INSERT OR REPLACE INTO stock VALUES ('leaked',1)"); throw error } }`,
  },
  {
    name: "reverse-preview-order",
    file: "preview.ts",
    symbol: "previewImport",
    replacement: `export function previewImport(csv: string, initial: Parameters<typeof original>[1]) { const result = original(csv, initial); return { ...result, rows: result.rows.reverse() } }`,
  },
  {
    name: "mutate-preview-input",
    file: "preview.ts",
    symbol: "previewImport",
    replacement: `export function previewImport(csv: string, initial: Parameters<typeof original>[1]) { const result = original(csv, initial); initial.push({sku:'mutation',available:1}); return result }`,
  },
  {
    name: "swallowed-preview-error",
    file: "preview.ts",
    symbol: "previewImport",
    replacement: `export function previewImport(csv: string, initial: Parameters<typeof original>[1]) { try { return original(csv, initial) } catch { return {counts:{inserted:0,updated:0},rows:[]} } }`,
  },
]
const results = []
for (const mutation of mutations) {
  const workspace = path.join(root, mutation.name)
  await mkdir(workspace, { recursive: true })
  await cp(path.join(source, "app"), path.join(workspace, "app"), { recursive: true })
  if (mutation.file) {
    const file = path.join(workspace, "app/src", mutation.file)
    const content = await Bun.file(file).text()
    const pattern = new RegExp(`export function ${mutation.symbol}\\(`)
    if (!pattern.test(content)) throw new Error(`Expected export absent: ${mutation.symbol}`)
    await Bun.write(file, content.replace(pattern, "function original(") + "\n" + mutation.replacement + "\n")
  }
  const child = Bun.spawn([process.execPath, probes, workspace], { stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await Bun.write(path.join(workspace, "probe.log"), stdout + stderr)
  // Syntax/import failures do not count as semantic defect detection.
  const valid = mutation.name === "control" ? exitCode === 0 : exitCode !== 0 && stderr.includes("AssertionError")
  results.push({ name: mutation.name, exitCode, valid, log: path.join(workspace, "probe.log") })
}
const report = { passed: results.every((result) => result.valid), source: path.resolve(source), root, results }
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
process.exitCode = report.passed ? 0 : 1
