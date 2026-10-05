import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { runRelationCounterexamples } from "../../script/fixtures/workflow-benchmark/relation-counterexamples"
import { relationScenario } from "../../script/fixtures/workflow-benchmark/relation-probe"

const tables: Parameters<typeof relationScenario>[0] = [
  { name: "parent", primary: ["id"], unique: [["name"]], foreign: [], row: { id: "p", name: "name" } },
  {
    name: "child",
    primary: ["id"],
    unique: [],
    foreign: [{ columns: ["parent_id"], target: "parent", targetColumns: ["id"], onDelete: "CASCADE" }],
    row: { id: "c", parent_id: "p" },
  },
]
const scenarios = [
  relationScenario(tables, { kind: "unique", table: "parent", columns: ["name"] }),
  relationScenario(tables, { kind: "foreign", table: "child", ...tables[1]!.foreign[0]! }),
  relationScenario(tables, { kind: "delete", table: "child", ...tables[1]!.foreign[0]! }),
]

test("actual durable tests distinguish missing assertions, detection and masked PK rejection", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const partial = await runRelationCounterexamples(input.app, input.scratch, scenarios)
  expect(partial.results.map((result) => result.status)).toEqual(["detected", "survived", "survived"])
  const file = path.join(input.app, "test/schema.test.ts")
  const original = await Bun.file(file).text()
  await Bun.write(
    file,
    original.replace(
      "});",
      `
    expect(()=>db.run("INSERT INTO child VALUES ('c','missing')")).toThrow();
    db.run("INSERT INTO child VALUES ('c','p')");db.run("DELETE FROM parent WHERE id='p'");
    expect(db.query("SELECT * FROM child").all()).toEqual([]);
  });`,
    ),
  )
  const complete = await runRelationCounterexamples(input.app, input.scratch, scenarios)
  expect(complete.passed).toBe(true)
  expect(complete.results.map((result) => result.status)).toEqual(["detected", "detected", "detected"])
  // Duplicate primary key makes this ostensibly unique-name test vacuous.
  await Bun.write(file, original.replace("('new','a')", "('p','a')"))
  const masked = await runRelationCounterexamples(input.app, input.scratch, scenarios.slice(0, 1))
  expect(masked.results[0]?.status).toBe("survived")
  for (const result of complete.results) {
    const evidence = await Bun.file(result.evidence!).json()
    expect(evidence.sourceUnchanged).toBe(true)
    expect(evidence.copyInputsUnchanged).toBe(true)
    expect(evidence.injectedInputs).toHaveLength(1)
    expect(evidence.injectedInputs[0].file).toBe("support/schema.ts")
  }
}, 60_000)

test("unsupported inline unique stays invalid instead of receiving coverage credit", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const file = path.join(input.app, "migrations/schema.sql")
  await Bun.write(
    file,
    (await Bun.file(file).text())
      .replace("name TEXT NOT NULL", "name TEXT NOT NULL UNIQUE")
      .replace("CREATE UNIQUE INDEX ix ON parent(name);", ""),
  )
  const result = await runRelationCounterexamples(input.app, input.scratch, scenarios.slice(0, 1))
  expect(result.passed).toBe(false)
  expect(result.results[0]?.status).toBe("invalid")
})

test("broken baselines, modified evaluators and unrelated triggers fail closed", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const file = path.join(input.app, "migrations/schema.sql")
  const sql = await Bun.file(file).text()
  await Bun.write(
    file,
    sql +
      "CREATE TRIGGER duplicate_name BEFORE UPDATE ON parent WHEN EXISTS(SELECT 1 FROM parent WHERE name=NEW.name AND id<>NEW.id) BEGIN SELECT RAISE(ABORT,'UNIQUE constraint failed: parent.name'); END;",
  )
  const trigger = await runRelationCounterexamples(input.app, input.scratch, scenarios.slice(0, 1))
  expect(trigger.results[0]?.status).toBe("invalid")
  await Bun.write(file, sql.replace("CREATE UNIQUE INDEX ix ON parent(name);", ""))
  const broken = await runRelationCounterexamples(input.app, input.scratch, scenarios)
  expect(broken.results.map((result) => result.status)).toEqual(["not_started", "not_started", "not_started"])
  await Bun.write(path.join(input.app, "support/relation-probe.ts"), "export function verifyRelationProbe() {}")
  await expect(runRelationCounterexamples(input.app, input.scratch, scenarios)).rejects.toThrow("Evaluator differs")
})

test("missing suites and mutant timeouts cannot be detected", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const file = path.join(input.app, "test/schema.test.ts")
  await Bun.write(file, "// no tests")
  const empty = await runRelationCounterexamples(input.app, input.scratch, scenarios)
  expect(empty.results.every((result) => result.status === "not_started")).toBe(true)
  await Bun.write(
    file,
    `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';
    test('timeout',async()=>{using db=await schemaDatabase('all');if(db.query('PRAGMA index_list(parent)').all()[0].unique===0)await Bun.sleep(10000);expect(1).toBe(1);});`,
  )
  const hung = await runRelationCounterexamples(input.app, input.scratch, scenarios.slice(0, 1), {
    testTimeoutMs: 300,
    budgetMs: 5_000,
  })
  expect(hung.results[0]?.status).toBe("invalid")
  await expect(
    runRelationCounterexamples(input.app, input.scratch, scenarios, { testFiles: ["test/../outside.test.ts"] }),
  ).rejects.toThrow()
}, 30_000)

test("large relation data uses a verified file instead of the Windows command line", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const large = relationScenario(
    tables,
    { kind: "unique", table: "parent", columns: ["name"] },
    { id: "p", name: "n".repeat(40_000) },
  )
  const result = await runRelationCounterexamples(input.app, input.scratch, [large])
  expect(result.passed).toBe(true)
  expect(result.scenariosUnchanged).toBe(true)
  const receipt = await Bun.file(result.baseline).json()
  expect(receipt.command.join(" ").length).toBeLessThan(10_000)
  expect((await Bun.file(result.scenarioInput).text()).length).toBeGreaterThan(100_000)
})

async function prepare(root: string) {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/schema/scratch")
  await mkdir(path.join(app, "node_modules"), { recursive: true })
  await mkdir(scratch, { recursive: true })
  await Bun.write(
    path.join(app, "migrations/schema.sql"),
    "CREATE TABLE parent(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);CREATE UNIQUE INDEX ix ON parent(name);CREATE TABLE child(id TEXT PRIMARY KEY NOT NULL,parent_id TEXT NOT NULL,FOREIGN KEY(parent_id) REFERENCES parent(id) ON DELETE CASCADE);",
  )
  await Bun.write(
    path.join(app, "support/schema.ts"),
    `import path from 'node:path';import {Database} from 'bun:sqlite';
    export async function schemaDatabase(_group:string){const db=new Database(':memory:');db.exec('PRAGMA foreign_keys=ON');
    const out=path.join(import.meta.dir,'../migrations');const entry={tag:'schema'};
    db.exec(await Bun.file(path.join(out, \\REPLACE\\)).text());return db;}`.replace(
      "\\REPLACE\\",
      "`${entry.tag}.sql`",
    ),
  )
  for (const file of ["sql-counterexample.ts", "relation-probe.ts"])
    await Bun.write(
      path.join(app, "support", file),
      Bun.file(path.join(import.meta.dir, "../../script/fixtures/workflow-benchmark", file)),
    )
  await Bun.write(
    path.join(app, "test/schema.test.ts"),
    `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';
    test('unique name',async()=>{using db=await schemaDatabase('all');db.run("INSERT INTO parent VALUES ('p','a')");expect(()=>db.run("INSERT INTO parent VALUES ('new','a')")).toThrow();});`,
  )
  return { app, scratch }
}
