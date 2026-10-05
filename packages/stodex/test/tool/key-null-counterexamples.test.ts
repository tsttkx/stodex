import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { changeSQLRelation } from "../../script/fixtures/workflow-benchmark/sql-counterexample"
import type { SQLRelation } from "../../script/fixtures/workflow-benchmark/sql-counterexample"
import { relationScenario, verifyRelationProbe } from "../../script/fixtures/workflow-benchmark/relation-probe"
import { runRelationCounterexamples } from "../../script/fixtures/workflow-benchmark/relation-counterexamples"
import { keyScenarios } from "../../script/fixtures/workflow-benchmark/key-scenarios"

const tables = [{ name: "item", primary: ["id"], unique: [["scope", "sku"]], required: ["id", "scope", "sku", "amount"], foreign: [], row: { id: "i", scope: "s", sku: "sku", amount: 1 } }]
const sql = `CREATE TABLE item(id TEXT NOT NULL,scope TEXT NOT NULL,sku TEXT NOT NULL,amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0),PRIMARY KEY(id));
CREATE UNIQUE INDEX ix ON item(scope,sku);`

test("primary and required-column probes prove a single observable defect without key masking", () => {
  const relations: SQLRelation[] = [{ kind: "primary", table: "item", columns: ["id"] }, ...tables[0]!.required.map(column => ({ kind: "notnull" as const, table: "item", columns: [column] }))]
  for (const relation of relations) {
    const scenario = relationScenario(tables, relation)
    const changed = changeSQLRelation(sql, relation)
    expect(changed.changes).toBe(1)
    using original = new Database(":memory:")
    using mutant = new Database(":memory:")
    original.exec(sql)
    mutant.exec(changed.sql)
    expect(verifyRelationProbe(original, scenario).outcome).toBe("rejected")
    expect(verifyRelationProbe(mutant, scenario, true).outcome).toBe("accepted")
    expect(() => verifyRelationProbe(mutant, scenario)).toThrow()
    expect(() => verifyRelationProbe(original, scenario, true)).toThrow()
    expect(mutant.query("SELECT * FROM item").all()).toEqual([])
    expect(() => mutant.run("INSERT INTO item VALUES ('bad','s','k',-1)")).toThrow()
  }
})

test("composite primary keys and named/inline clauses retain unrelated constraints", () => {
  const composite = [{ name: "pair", primary: ["a", "b"], unique: [], required: ["a", "b"], foreign: [], row: { a: "a", b: "b" } }]
  const relation: SQLRelation = { kind: "primary", table: "pair", columns: ["a", "b"] }
  const source = "CREATE TABLE pair(a TEXT NOT NULL,b TEXT NOT NULL,CONSTRAINT pk PRIMARY KEY(a,b));"
  const changed = changeSQLRelation(source, relation)
  expect(changed.changes).toBe(1)
  using db = new Database(":memory:")
  db.exec(changed.sql)
  expect(verifyRelationProbe(db, relationScenario(composite, relation), true).outcome).toBe("accepted")
  expect(() => db.run("INSERT INTO pair VALUES (NULL,'b')")).toThrow()
  const inline = 'CREATE TABLE item(id TEXT CONSTRAINT pk PRIMARY KEY NOT NULL,scope TEXT NOT NULL,sku TEXT NOT NULL,amount INTEGER NOT NULL);'
  expect(changeSQLRelation(inline, { kind: "primary", table: "item", columns: ["id"] }).sql).not.toContain("CONSTRAINT pk")
  expect(changeSQLRelation("CREATE TABLE item(id INTEGER PRIMARY KEY AUTOINCREMENT)", { kind: "primary", table: "item", columns: ["id"] }).changes).toBe(0)
  expect(changeSQLRelation("CREATE TABLE item(id TEXT NOT NULL ON CONFLICT IGNORE)", { kind: "notnull", table: "item", columns: ["id"] }).changes).toBe(0)
  expect(changeSQLRelation("CREATE TABLE other(id TEXT NOT NULL CHECK('NOT NULL PRIMARY KEY'<>''))", { kind: "notnull", table: "item", columns: ["id"] }).changes).toBe(0)
})

test("broken FK metadata, unrelated guards and undeclared NULL obligations are invalid probes", () => {
  const primary: SQLRelation = { kind: "primary", table: "item", columns: ["id"] }
  using referenced = new Database(":memory:")
  referenced.exec(changeSQLRelation(sql, primary).sql + "CREATE TABLE child(id TEXT, item_id TEXT REFERENCES item(id));")
  expect(() => verifyRelationProbe(referenced, relationScenario(tables, primary), true)).toThrow()
  using guarded = new Database(":memory:")
  guarded.exec(changeSQLRelation(sql, primary).sql + "CREATE TRIGGER guard BEFORE UPDATE ON item BEGIN SELECT RAISE(ABORT,'unrelated'); END;")
  expect(() => verifyRelationProbe(guarded, relationScenario(tables, primary), true)).toThrow("unrelated")
  expect(() => relationScenario(tables.map(table => ({ ...table, required: [] })), { kind: "notnull", table: "item", columns: ["amount"] })).toThrow("explicit required-column")
})

test("referenced primary keys stay explicit review obligations instead of silently receiving credit", () => {
  const definitions = tables.map(table => ({ ...table, columns: Object.keys(table.row) }))
  const child = { name: "child", columns: ["id", "item_id"], primary: ["id"], unique: [], required: ["id", "item_id"], foreign: [{ columns: ["item_id"], target: "item", targetColumns: ["id"], onDelete: "RESTRICT" }], row: { id: "c", item_id: "i" } }
  const result = keyScenarios([...definitions, child])
  expect(result.reviewRequired.map(item => item.table)).toEqual(["item"])
  expect(result.scenarios.filter(item => item.relation.kind === "primary").map(item => item.relation.table)).toEqual(["child"])
  expect(result.scenarios.filter(item => item.relation.kind === "notnull")).toHaveLength(6)
  expect(keyScenarios([...definitions, child], ["child"]).reviewRequired).toEqual([])
  expect(() => keyScenarios(definitions, ["absent"])).toThrow()
  expect(() => keyScenarios(definitions.map(table => ({ ...table, required: ["absent"] })))).toThrow()
})

test("native model-test boundary distinguishes masked assertions, repaired assertions and invalid mutants", async () => {
  await using dir = await tmpdir()
  const app = path.join(dir.path, "app")
  const scratch = path.join(dir.path, "artifacts/schema/scratch")
  await mkdir(path.join(app, "node_modules"), { recursive: true })
  await mkdir(scratch, { recursive: true })
  await Bun.write(path.join(app, "schema.sql"), sql)
  await Bun.write(path.join(app, "support/schema.ts"), `import {Database} from 'bun:sqlite'; export async function schemaDatabase(){const db=new Database(':memory:'); const statement=await Bun.file('schema.sql').text();db.exec(statement);return db}`)
  for (const file of ["sql-counterexample.ts", "relation-probe.ts"]) await Bun.write(path.join(app, "support", file), Bun.file(path.join(import.meta.dir, "../../script/fixtures/workflow-benchmark", file)))
  const file = path.join(app, "test/schema.test.ts")
  const masked = `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';test('primary',async()=>{using db=await schemaDatabase();db.run("INSERT INTO item VALUES ('i','s','k',1)");expect(()=>db.run("INSERT INTO item VALUES ('i','s','k',1)")).toThrow();});`
  await Bun.write(file, masked)
  const scenarios = [relationScenario(tables, { kind: "primary", table: "item", columns: ["id"] }), relationScenario(tables, { kind: "notnull", table: "item", columns: ["amount"] })]
  const before = await runRelationCounterexamples(app, scratch, scenarios)
  expect(before.results.map(result => result.status)).toEqual(["survived", "survived"])
  await Bun.write(file, masked.replace("expect(()=>db.run(\"INSERT INTO item VALUES ('i','s','k',1)\"))", "expect(()=>db.run(\"INSERT INTO item VALUES ('i','other','k',1)\"))") + `test('null',async()=>{using db=await schemaDatabase();expect(()=>db.run("INSERT INTO item VALUES ('i','s','k',NULL)")).toThrow();});`)
  const repaired = await runRelationCounterexamples(app, scratch, scenarios)
  expect(repaired.passed).toBe(true)
  expect(repaired.results.map(result => result.status)).toEqual(["detected", "detected"])
  await Bun.write(path.join(app, "schema.sql"), sql + "CREATE TABLE child(id TEXT,item_id TEXT REFERENCES item(id));")
  const invalid = await runRelationCounterexamples(app, scratch, scenarios.slice(0, 1))
  expect(invalid.results[0]?.status).toBe("invalid")
  expect(invalid.passed).toBe(false)
}, 60000)
