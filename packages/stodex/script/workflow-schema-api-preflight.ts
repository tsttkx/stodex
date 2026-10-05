import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { inspectSchemaApi } from "./fixtures/workflow-benchmark/schema-api"
import { schemaTables } from "./fixtures/workflow-benchmark/schema-contract"

const root = path.resolve(`D:/stodex-tests/schema-api-controls-${Date.now()}`)
const dependency = path.resolve(
  process.argv[2] ?? "D:/stodex-tests/workflow-plan-metadata-plan-3-1790593434190/workspace/app/node_modules",
)
const source = [
  'import { sqliteTable, text } from "drizzle-orm/sqlite-core"',
  ...schemaTables
    .filter((table) => table.group === "identity")
    .map(
      (table) =>
        `export const ${table.name} = sqliteTable(${JSON.stringify(table.name)}, {${table.columns.map((column) => `${JSON.stringify(column)}:text(${JSON.stringify(column)})`).join(",")}})`,
    ),
].join("\n")
const results = []
for (const control of [
  { name: "correct-properties", from: "", to: "", requirement: undefined },
  {
    name: "camelcase-same-sql",
    from: '"password_hash":',
    to: '"passwordHash":',
    requirement: "snake_case column properties",
  },
  {
    name: "missing-named-export",
    from: "export const users",
    to: "export const people",
    requirement: "named Drizzle table export",
  },
  {
    name: "wrong-table-name",
    from: 'sqliteTable("users"',
    to: 'sqliteTable("people"',
    requirement: "exact SQL table name",
  },
  {
    name: "wrong-sql-column",
    from: 'text("password_hash")',
    to: 'text("passwordHash")',
    requirement: "property and SQL column name agree",
  },
  {
    name: "extra-column-property",
    from: '"password_hash":',
    to: '"extra":text("extra"),"password_hash":',
    requirement: "snake_case column properties",
  },
]) {
  const workspace = path.join(root, control.name)
  await mkdir(path.join(workspace, "app/src/schema"), { recursive: true })
  await symlink(dependency, path.join(workspace, "app/node_modules"), "junction")
  if (control.from) assert.ok(source.includes(control.from), "Control must actually change source")
  await Bun.write(
    path.join(workspace, "app/src/schema/identity.ts"),
    control.from ? source.replace(control.from, control.to) : source,
  )
  const result = await inspectSchemaApi(workspace, ["identity"])
  assert.equal(result.tables, 3)
  assert.equal(result.status, control.requirement ? "mismatch" : "matched")
  if (control.requirement) assert.ok(result.findings.some((finding) => finding.requirement === control.requirement))
  results.push({ control: control.name, result })
}
const actual = await inspectSchemaApi("D:/stodex-tests/workflow-plan-metadata-plan-3-1790593434190/workspace", [
  "identity",
])
assert.equal(actual.status, "mismatch")
assert.ok(actual.findings.some((finding) => finding.actual.includes("passwordHash")))
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      passed: true,
      scope:
        "Six explicit API controls use real Drizzle tables but not full database contracts; separate actual Luna false-PASS artifact inspected without mutation.",
      results,
      actual,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, controls: results.length, actualFindings: actual.findings.length }))
