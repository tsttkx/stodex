import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { schemaGroups, schemaTables } from "../../script/fixtures/workflow-benchmark/schema-contract"
import { scopeSchemaTables } from "../../script/fixtures/workflow-benchmark/schema-scope"
import type { SchemaDatabaseGroup } from "../../script/fixtures/workflow-benchmark/schema-scope"
import { runSchemaCoverage, schemaRelationScenarios } from "../../script/fixtures/workflow-benchmark/schema-coverage"
import { schemaWorkflowGraph } from "../../script/fixtures/workflow-benchmark/schema-graph"
import { contractStageGraph } from "../../script/fixtures/workflow-benchmark/contract-stages"
import {
  contractUnitGraph,
  schemaUnitSteps,
  schemaAssemblySteps,
} from "../../script/fixtures/workflow-benchmark/contract-units"

test("bounded delivery units retain every output, full review and accepted dependencies", () => {
  const original = schemaWorkflowGraph(false)
  original.tasks[0]!.outputs!.push("app/test/contract.test.ts")
  const stages = contractStageGraph(original)
  const before = JSON.stringify(stages)
  const graph = contractUnitGraph(stages)
  expect(graph.tasks.map((task) => task.id)).toEqual([...schemaGroups, "assembly"])
  expect(graph.tasks.every((task) => task.review_mode === "full")).toBe(true)
  expect(graph.tasks.flatMap((task) => task.outputs!).sort()).toEqual(original.tasks[0]!.outputs!.toSorted())
  expect(new Set(graph.tasks.flatMap((task) => task.outputs!)).size).toBe(original.tasks[0]!.outputs!.length)
  expect(graph.tasks.map((task) => task.dependencies)).toEqual([
    [],
    ["identity"],
    ["identity"],
    ["identity", "commerce"],
    [...schemaGroups],
  ])
  expect(graph.tasks.at(-1)!.acceptance_criteria).toEqual(stages.tasks[1]!.acceptance_criteria)
  expect(graph.tasks.at(-1)!.constraints).toEqual(stages.tasks[1]!.constraints)
  for (const group of schemaGroups) {
    expect(schemaUnitSteps(group).map((step) => step.name)).toEqual([
      "api",
      "schema-types",
      "schema-tests",
      "schema-metadata",
      "schema-coverage",
    ])
    expect(graph.tasks.find((task) => task.id === group)!.constraints!.retry_budget).toBe(
      stages.tasks[0]!.constraints!.retry_budget,
    )
  }
  expect(JSON.stringify(stages)).toBe(before)
  expect(() => contractUnitGraph(original)).toThrow()
  expect(schemaAssemblySteps.map((step) => step.name)).toEqual([
    "api",
    "typecheck",
    "tests",
    "schema",
    "metadata",
    "migration-generation",
    "regressions",
    "schema-coverage",
    "counterexamples",
  ])
})

test("module-owned cases partition the original 124 checks and relations exactly", () => {
  const before = JSON.stringify(schemaTables)
  const whole = scopeSchemaTables(schemaTables)
  const cases = (tables: typeof schemaTables, targets: string[]) => [
    ...tables.flatMap((table) =>
      table.invalid.map((patch, index) => JSON.stringify(["check", table.name, index, patch])),
    ),
    ...schemaRelationScenarios(tables)
      .filter((row) => targets.includes(row.relation.table))
      .map((row) => JSON.stringify(row.relation)),
  ]
  const original = cases(
    whole.tables,
    whole.targets.map((table) => table.name),
  )
  const units = schemaGroups.flatMap((group) => {
    const scope = scopeSchemaTables(schemaTables, group)
    expect(scope.targets.every((table) => table.group === group)).toBe(true)
    expect(scope.tables.filter((table) => table.group !== group).every((table) => table.invalid.length === 0)).toBe(
      true,
    )
    return cases(
      scope.tables,
      scope.targets.map((table) => table.name),
    )
  })
  expect(original).toHaveLength(124)
  expect(new Set(units).size).toBe(124)
  expect(units.sort()).toEqual(original.sort())
  expect(scopeSchemaTables(schemaTables, "stock").groups).toEqual(["identity", "stock"])
  expect(scopeSchemaTables(schemaTables, "operations").groups).toEqual(["identity", "commerce", "operations"])
  expect(JSON.stringify(schemaTables)).toBe(before)
})

test("scope rejects missing dependencies, unknown targets and ambiguous tables", () => {
  expect(() => scopeSchemaTables(schemaTables, "toString" as SchemaDatabaseGroup)).toThrow("Unknown")
  expect(() =>
    scopeSchemaTables(
      schemaTables.filter((table) => table.group !== "identity"),
      "stock",
    ),
  ).toThrow("Missing required")
  expect(() => scopeSchemaTables([...schemaTables, schemaTables[0]!], "identity")).toThrow()
  expect(() =>
    scopeSchemaTables(
      schemaTables.map((table) =>
        table.name === "inventory"
          ? {
              ...table,
              foreign: [
                { columns: ["product_id"], target: "after_sales", targetColumns: ["id"], onDelete: "RESTRICT" },
              ],
            }
          : table,
      ),
      "stock",
    ),
  ).toThrow("omits a foreign-key dependency")
})

test("partial generated schema collects real defects without future modules and keeps the full available baseline", async () => {
  await using dir = await tmpdir()
  const app = path.join(dir.path, "app")
  const scratch = path.join(dir.path, "artifacts/stock/scratch")
  await mkdir(path.join(app, "node_modules"), { recursive: true })
  await mkdir(scratch, { recursive: true })
  for (const file of [
    "schema-coverage.ts",
    "schema-scope.ts",
    "relation-counterexamples.ts",
    "relation-probe.ts",
    "coverage-witness.ts",
    "contract-counterexamples.ts",
    "sql-counterexample.ts",
    "verification-workspace.ts",
  ])
    await Bun.write(
      path.join(app, "support", file),
      Bun.file(path.join(import.meta.dir, "../../script/fixtures/workflow-benchmark", file)),
    )
  const parent =
    "CREATE TABLE parent(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,amount INTEGER CHECK(amount>0));CREATE UNIQUE INDEX parent_name ON parent(name);"
  await Bun.write(path.join(app, "migrations/identity.sql"), parent)
  await Bun.write(
    path.join(app, "migrations/stock.sql"),
    parent +
      "CREATE TABLE child(id TEXT PRIMARY KEY NOT NULL,parent_id TEXT NOT NULL,qty INTEGER CHECK(qty>0),FOREIGN KEY(parent_id) REFERENCES parent(id) ON DELETE CASCADE);",
  )
  await Bun.write(
    path.join(app, "support/schema.ts"),
    `import path from 'node:path';import assert from 'node:assert/strict';import {Database} from 'bun:sqlite';
export async function schemaDatabase(group:string){assert.ok(['identity','stock'].includes(group),'future modules do not exist');const db=new Database(':memory:');db.exec('PRAGMA foreign_keys=ON');const out=path.join(import.meta.dir,'../migrations');const entry={tag:group};db.exec(await Bun.file(path.join(out, \`\${entry.tag}.sql\`)).text());return db;}`,
  )
  await Bun.write(
    path.join(app, "test/identity.test.ts"),
    `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';test('parent',async()=>{using db=await schemaDatabase('identity');db.run("INSERT INTO parent VALUES ('p','A',1)");expect(db.query('SELECT count(*) n FROM parent').get()).toEqual({n:1});});`,
  )
  const testFile = path.join(app, "test/stock.test.ts")
  const testSource = `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';test('child',async()=>{using db=await schemaDatabase('stock');db.run("INSERT INTO parent VALUES ('p','A',1)");db.run("INSERT INTO child VALUES ('c','p',1)");expect(db.query("SELECT qty FROM child WHERE id='c'").get()).toEqual({qty:1});
// boundaries
});`
  await Bun.write(testFile, testSource)
  const tables: Parameters<typeof runSchemaCoverage>[2] = [
    {
      name: "parent",
      group: "identity",
      columns: ["id", "name", "amount"],
      primary: ["id"],
      unique: [["name"]],
      foreign: [],
      row: { id: "p", name: "A", amount: 1 },
      invalid: [{ amount: 0 }],
    },
    {
      name: "child",
      group: "stock",
      columns: ["id", "parent_id", "qty"],
      primary: ["id"],
      unique: [],
      foreign: [{ columns: ["parent_id"], target: "parent", targetColumns: ["id"], onDelete: "CASCADE" }],
      row: { id: "c", parent_id: "p", qty: 1 },
      invalid: [{ qty: 0 }],
    },
    {
      name: "future",
      group: "commerce",
      columns: ["id"],
      primary: ["id"],
      unique: [],
      foreign: [],
      row: { id: "f" },
      invalid: [{ id: "" }],
    },
  ]
  const missing = await runSchemaCoverage(app, scratch, tables, "stock")
  expect(missing.passed).toBe(false)
  expect(missing.results.map((row) => row.status)).toEqual(["survived", "survived", "survived"])
  expect(missing.targetTables).toEqual(["child"])
  expect(missing.sourceTables).toEqual(["parent", "child"])
  expect(missing.errors).toEqual([])
  expect(missing.diagnostics!.entries).toHaveLength(3)
  for (const item of missing.diagnostics!.entries)
    expect((await Bun.file(item.artifact).json()).databaseGroup).toBe("stock")
  await Bun.write(
    testFile,
    testSource.replace(
      "// boundaries",
      `expect(()=>db.run("UPDATE child SET qty=0 WHERE id='c'")).toThrow();expect(()=>db.run("UPDATE child SET parent_id='missing' WHERE id='c'")).toThrow();db.run("DELETE FROM parent WHERE id='p'");expect(db.query("SELECT * FROM child WHERE id='c'").get()).toBeNull();`,
    ),
  )
  const fixed = await runSchemaCoverage(app, scratch, tables, "stock")
  expect(fixed.passed).toBe(true)
  expect(fixed.results.map((row) => row.status)).toEqual(["detected", "detected", "detected"])
  await expect(runSchemaCoverage(app, scratch, tables)).rejects.toThrow()
  // Accepted dependency tests still participate in the baseline. A scoped
  // mutation must not hide an unrelated failing test in the available project.
  await Bun.write(
    path.join(app, "test/identity.test.ts"),
    "import {test,expect} from 'bun:test';test('dependency regression',()=>expect(1).toBe(2));",
  )
  const broken = await runSchemaCoverage(app, scratch, tables, "stock")
  expect(broken.passed).toBe(false)
  expect(broken.results.every((row) => row.status === "not_started")).toBe(true)
}, 90_000)
