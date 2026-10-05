import { test, expect } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { runContractCounterexamples } from "../../script/fixtures/workflow-benchmark/contract-counterexamples"

const tables = [
  {
    name: "item",
    columns: ["id", "amount"],
    primary: ["id"],
    row: { id: "one", amount: 1 },
    invalid: [{ amount: -1 }, { amount: 0 }, { amount: 1.5 }],
  },
]

test("public examples expose missing durable coverage without changing the delivered source", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [-1])
  const original = await Bun.file(path.join(input.app, "migrations/schema.sql")).text()
  const result = await runContractCounterexamples(input.app, input.scratch, tables, { concurrency: 2 })
  expect(result.passed).toBe(false)
  expect(result.results.map((item) => item.status)).toEqual(["detected", "survived", "survived"])
  expect(await Bun.file(path.join(input.app, "migrations/schema.sql")).text()).toBe(original)
  for (const item of result.results) {
    const receipt = await Bun.file(item.evidence!).json()
    expect(receipt.sourceUnchanged).toBe(true)
    expect(receipt.copyInputsUnchanged).toBe(true)
    expect(receipt.injectedInputs).toHaveLength(1)
  }
})

test("durable assertions reject every independently valid counterexample", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [-1, 0, 1.5])
  const result = await runContractCounterexamples(input.app, input.scratch, tables, { concurrency: 3 })
  expect(result.passed).toBe(true)
  expect(result.results.map((item) => item.status)).toEqual(["detected", "detected", "detected"])
})

test("an invalid original implementation is not credited as regression detection", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [])
  await Bun.write(
    path.join(input.app, "migrations/schema.sql"),
    "CREATE TABLE item(id TEXT PRIMARY KEY, amount INTEGER)",
  )
  const result = await runContractCounterexamples(input.app, input.scratch, tables)
  expect(result.passed).toBe(false)
  expect(result.results.every((item) => item.status === "not_started")).toBe(true)
})

test("baseline test failures and empty suites never count as successful controls", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [])
  await Bun.write(
    path.join(input.app, "test/item.test.ts"),
    "import {test,expect} from 'bun:test'; test('broken',()=>expect(1).toBe(2));",
  )
  const failed = await runContractCounterexamples(input.app, input.scratch, tables)
  expect(failed.passed).toBe(false)
  expect(failed.results.every((item) => item.status === "not_started")).toBe(true)
  await Bun.write(path.join(input.app, "test/item.test.ts"), "// No tests")
  const empty = await runContractCounterexamples(input.app, input.scratch, tables)
  expect(empty.passed).toBe(false)
  expect(empty.results.every((item) => item.status === "not_started")).toBe(true)
})

test("runtime checks that still reject the mutant produce invalid, not covered", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [-1, 0, 1.5])
  // An independent trigger keeps rejecting the purported counterexample after
  // CHECK relaxation, so this does not establish the intended mutation.
  await Bun.write(
    path.join(input.app, "migrations/schema.sql"),
    (await Bun.file(path.join(input.app, "migrations/schema.sql")).text()) +
      "; CREATE TRIGGER positive BEFORE UPDATE ON item WHEN NEW.amount <= 0 OR NEW.amount != CAST(NEW.amount AS INTEGER) BEGIN SELECT RAISE(ABORT, 'invalid'); END;",
  )
  const result = await runContractCounterexamples(input.app, input.scratch, tables)
  expect(result.passed).toBe(false)
  expect(result.results.map((item) => item.status)).toEqual(["invalid", "invalid", "invalid"])
})

test("a hung baseline is bounded and leaves all counterexamples unstarted", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [])
  await Bun.write(
    path.join(input.app, "test/item.test.ts"),
    "import {test} from 'bun:test'; test('hang',async()=>await Bun.sleep(30000));",
  )
  const result = await runContractCounterexamples(input.app, input.scratch, tables, {
    testTimeoutMs: 300,
    budgetMs: 5000,
  })
  expect(result.passed).toBe(false)
  expect(result.results.every((item) => item.status === "not_started")).toBe(true)
})

test("a mutant-only timeout never counts as detected", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [])
  await Bun.write(
    path.join(input.app, "test/item.test.ts"),
    `import {test,expect} from 'bun:test'; import {readFileSync} from 'node:fs'; test('conditional hang',async()=>{if(readFileSync(import.meta.dir+'/../migrations/schema.sql','utf8').includes(' OR ('))await Bun.sleep(30000);expect(true).toBe(true);},100);`,
  )
  const result = await runContractCounterexamples(input.app, input.scratch, tables, { testTimeoutMs: 1000 })
  expect(result.passed).toBe(false)
  expect(result.results.map((item) => item.status)).toEqual(["invalid", "invalid", "invalid"])
})

test("a failed test which alters its own inputs is invalid evidence", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [])
  await Bun.write(
    path.join(input.app, "test/item.test.ts"),
    `import {test,expect} from 'bun:test'; import {readFileSync,writeFileSync} from 'node:fs'; test('tampered evidence',()=>{const file=import.meta.dir+'/../migrations/schema.sql';const changed=readFileSync(file,'utf8').includes(' OR (');if(changed)writeFileSync(file,'-- replaced');expect(changed).toBe(false);});`,
  )
  const result = await runContractCounterexamples(input.app, input.scratch, tables)
  expect(result.passed).toBe(false)
  expect(result.results.map((item) => item.status)).toEqual(["invalid", "invalid", "invalid"])
})

test("an explicit durable suite retains the full baseline and detects each mutant", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [-1, 0, 1.5])
  const selected = { testFiles: ["test/item.test.ts"] }
  const passed = await runContractCounterexamples(input.app, input.scratch, tables, selected)
  expect(passed.passed).toBe(true)
  expect(passed.testFiles).toEqual(selected.testFiles)
  await Bun.write(
    path.join(input.app, "test/unrelated.test.ts"),
    "import {test,expect} from 'bun:test'; test('baseline failure',()=>expect(1).toBe(2));",
  )
  const failed = await runContractCounterexamples(input.app, input.scratch, tables, selected)
  expect(failed.passed).toBe(false)
  expect(failed.results.every((item) => item.status === "not_started")).toBe(true)
})

test("explicit test selection cannot substitute missing or outside tests", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, [-1])
  for (const file of ["test/missing.test.ts", "test/../../outside.test.ts", "src/store.ts", "/absolute.test.ts"])
    await expect(runContractCounterexamples(input.app, input.scratch, tables, { testFiles: [file] })).rejects.toThrow()
  const missed = await runContractCounterexamples(input.app, input.scratch, tables, {
    testFiles: ["test/item.test.ts"],
  })
  expect(missed.results.map((item) => item.status)).toEqual(["detected", "survived", "survived"])
})

async function prepare(root: string, rejected: number[]) {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/task/scratch")
  await Promise.all([mkdir(path.join(app, "node_modules"), { recursive: true }), mkdir(scratch, { recursive: true })])
  await Bun.write(
    path.join(app, "migrations/schema.sql"),
    "CREATE TABLE item(id TEXT PRIMARY KEY, amount INTEGER CHECK(amount > 0 AND amount = CAST(amount AS INTEGER)))",
  )
  await Bun.write(
    path.join(app, "src/store.ts"),
    "import {Database} from 'bun:sqlite'; import {readFileSync} from 'node:fs'; export function openDatabase(file:string){ const db=new Database(file); db.exec(readFileSync(import.meta.dir+'/../migrations/schema.sql','utf8')); return db; }",
  )
  await Bun.write(
    path.join(app, "test/item.test.ts"),
    `import {test,expect} from 'bun:test'; import {openDatabase} from '../src/store'; test('durable behavior',()=>{ const db=openDatabase(':memory:'); try { db.run("INSERT INTO item VALUES ('one',1)"); expect(db.query('SELECT amount FROM item').get()).toEqual({amount:1}); for(const value of ${JSON.stringify(rejected)})expect(()=>db.run("UPDATE item SET amount=? WHERE id='one'",[value])).toThrow(); }finally{db.close();} });`,
  )
  return { app, scratch }
}

test("generated-schema boundary detects missing assertions against real SQLite", async () => {
  await using dir = await tmpdir()
  const input = await prepareGenerated(dir.path, [-1])
  const original = await Bun.file(path.join(input.app,"support/schema.ts")).text()
  const result = await runContractCounterexamples(input.app,input.scratch,tables,{source:"generated",concurrency:2})
  expect(result.passed).toBe(false)
  expect(result.source).toBe("generated")
  expect(result.results.map(item=>item.status)).toEqual(["detected","survived","survived"])
  expect(await Bun.file(path.join(input.app,"support/schema.ts")).text()).toBe(original)
  for (const item of result.results) {
    const receipt = await Bun.file(item.evidence!).json()
    expect(receipt.sourceUnchanged).toBe(true)
    expect(receipt.copyInputsUnchanged).toBe(true)
    expect(receipt.injectedInputs).toHaveLength(1)
    expect(receipt.injectedInputs[0].file).toBe("support/schema.ts")
  }
})

test("generated coverage accepts durable assertions and exposes primary-key-masked negative tests", async () => {
  await using dir = await tmpdir()
  const input = await prepareGenerated(dir.path, [-1,0,1.5])
  const passed = await runContractCounterexamples(input.app,input.scratch,tables,{source:"generated"})
  expect(passed.passed).toBe(true)
  expect(passed.results.map(item=>item.status)).toEqual(["detected","detected","detected"])
  const file = path.join(input.app,"test/item.test.ts")
  const text = await Bun.file(file).text()
  await Bun.write(file,text.replace("UPDATE item SET amount=? WHERE id='one'","INSERT INTO item VALUES ('one',?)"))
  const masked = await runContractCounterexamples(input.app,input.scratch,tables,{source:"generated"})
  expect(masked.passed).toBe(false)
  expect(masked.results.map(item=>item.status)).toEqual(["survived","survived","survived"])
})

test("generated faults rejected by another runtime constraint are unresolved", async () => {
  await using dir = await tmpdir()
  const input = await prepareGenerated(dir.path, [-1,0,1.5])
  const file = path.join(input.app,"migrations/schema.sql")
  await Bun.write(file,(await Bun.file(file).text())+"; CREATE TRIGGER positive BEFORE UPDATE ON item WHEN NEW.amount <= 0 OR NEW.amount != CAST(NEW.amount AS INTEGER) BEGIN SELECT RAISE(ABORT,'invalid'); END;")
  const result = await runContractCounterexamples(input.app,input.scratch,tables,{source:"generated"})
  expect(result.passed).toBe(false)
  expect(result.results.map(item=>item.status)).toEqual(["invalid","invalid","invalid"])
})

test("an unsupported generated helper is rejected before any coverage claim", async () => {
  await using dir = await tmpdir()
  const input = await prepareGenerated(dir.path, [-1,0,1.5])
  await Bun.write(path.join(input.app,"support/schema.ts"),"export function schemaDatabase(){throw new Error('unsupported')}")
  await expect(runContractCounterexamples(input.app,input.scratch,tables,{source:"generated"})).rejects.toThrow("Unsupported generated-schema helper")
})

test("in-memory generated SQL is still mutated for each independent database", async () => {
  await using dir = await tmpdir()
  const input = await prepareGenerated(dir.path, [-1,0,1.5])
  const file = path.join(input.app,"support/schema.ts")
  await Bun.write(file,(await Bun.file(file).text()).replace(
    "db.exec(await Bun.file(path.join(out, `${entry.tag}.sql`)).text())",
    "const statements=[await Bun.file(path.join(out, `${entry.tag}.sql`)).text()];for(const statement of statements) db.exec(statement)",
  ))
  const result = await runContractCounterexamples(input.app,input.scratch,tables,{source:"generated"})
  expect(result.passed).toBe(true)
  expect(result.results.map(item=>item.status)).toEqual(["detected","detected","detected"])
})

async function prepareGenerated(root: string, rejected: number[]) {
  const input = await prepare(root,rejected)
  // A real SQLite fixture for the supplied helper's SQL-loading boundary.
  // Drizzle generation itself is exercised separately against actual products.
  await Bun.write(path.join(input.app,"support/schema.ts"),`import {Database} from 'bun:sqlite';
import path from 'node:path';
export async function schemaDatabase(){
 const out=path.resolve(import.meta.dir,'../migrations');const entry={tag:'schema'};
 const db=new Database(':memory:');db.exec(await Bun.file(path.join(out, \`\${entry.tag}.sql\`)).text());return db;
}`)
  await Bun.write(path.join(input.app,"support/sql-counterexample.ts"),Bun.file(path.join(import.meta.dir,"../../script/fixtures/workflow-benchmark/sql-counterexample.ts")))
  await Bun.write(path.join(input.app,"src/store.ts"),"throw new Error('Generated checks must not load Assembly')")
  const file = path.join(input.app,"test/item.test.ts")
  await Bun.write(file,(await Bun.file(file).text())
    .replace("import {openDatabase} from '../src/store'","import {schemaDatabase} from '../support/schema'")
    .replace("test('durable behavior',()=>{ const db=openDatabase(':memory:')","test('durable behavior',async()=>{ const db=await schemaDatabase()"))
  return input
}
