import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"
import { runVerificationWorkspace } from "../../script/fixtures/workflow-benchmark/verification-workspace"

async function prepare(root: string) {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/task/scratch")
  await Promise.all([mkdir(path.join(app, "node_modules"), { recursive: true }), mkdir(scratch, { recursive: true })])
  await Bun.write(path.join(app, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>0))")
  await Bun.write(path.join(app, "support/schema-generation-options.json"), JSON.stringify({ reuse: true, acrossProcesses: true, acrossCopies: true }))
  const text = `import { Database } from "bun:sqlite"
import { reuseSchemaGeneration } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../script/fixtures/workflow-benchmark/schema-generation-reuse.ts")).href)}
export async function open() {
 const statements = await reuseSchemaGeneration(process.cwd(), "stock", async () => {
  await Bun.write(".checks/calls/" + crypto.randomUUID(), "generated")
  return [await Bun.file("schema.sql").text()]
 }, true)
 const db = new Database(":memory:")
 for (const statement of statements) db.exec(statement)
 return db
}`
  await Bun.write(path.join(app, "support/schema.ts"), text)
  const baseline = await runVerificationWorkspace(app, scratch, ["--eval", `import {open} from './support/schema.ts'; const db=await open(); db.close()`], 15000, true)
  expect(baseline.exitCode).toBe(0)
  const override = { file: "support/schema.ts", sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"), text: text.replace("db.exec(statement)", 'db.exec(statement.replace("CHECK(amount>0)","CHECK(amount>=0)"))') }
  return { app, scratch, baseline, source: path.join(baseline.evidence, "result.json"), override }
}

test("actual native mutation copies reuse only same-input SQL and still create fresh databases", async () => {
  await using dir = await tmpdir()
  const fixture = await prepare(dir.path)
  const command = `import assert from 'node:assert/strict'; import {open} from './support/schema.ts'; const a=await open(); const b=await open(); a.run('INSERT INTO item VALUES(1,0)'); assert.deepEqual(b.query('SELECT * FROM item').all(),[]); assert.throws(()=>b.run('INSERT INTO item VALUES(2,-1)')); a.close();b.close();console.log('ACTUAL_MUTATION')`
  for (const iteration of [0, 1]) {
    const result = await runVerificationWorkspace(fixture.app, fixture.scratch, ["--eval", command], 15000, true, false, [fixture.override], undefined, fixture.source)
    expect(result.exitCode).toBe(0)
    expect(result.signalCode).toBeNull()
    expect(result.copyInputsUnchanged).toBe(true)
    expect(result.generationTransfer?.records).toHaveLength(1)
    expect(result.generationTransfer?.records[0]?.group).toBe("stock")
    expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: result.workdir, dot: true }))).toHaveLength(0)
    expect(await Bun.file(path.join(result.evidence, "stdout.log")).text()).toContain("ACTUAL_MUTATION")
  }
  expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: fixture.baseline.workdir, dot: true }))).toHaveLength(1)
}, 30000)

test("SQL transfer rejects stale, failed, mutated or corrupt baselines and arbitrary source overrides", async () => {
  await using dir = await tmpdir()
  const fixture = await prepare(dir.path)
  const invoke = (overrides = [fixture.override]) => runVerificationWorkspace(fixture.app, fixture.scratch, ["--eval", "throw Error('must not run')"], 15000, true, false, overrides, undefined, fixture.source)
  const receipt = await Bun.file(fixture.source).text()
  await Bun.write(fixture.source, JSON.stringify({ ...JSON.parse(receipt), exitCode: 1 }))
  await expect(invoke()).rejects.toThrow("passed baseline")
  await Bun.write(fixture.source, receipt)
  const schema = await Bun.file(path.join(fixture.app, "schema.sql")).text()
  await Bun.write(path.join(fixture.app, "schema.sql"), schema + " ")
  await expect(invoke()).rejects.toThrow("other inputs")
  await Bun.write(path.join(fixture.app, "schema.sql"), schema)
  await expect(invoke([{ file: "schema.sql", sha256: new Bun.CryptoHasher("sha256").update(schema).digest("hex"), text: schema + " " }])).rejects.toThrow("restricted")
  await Bun.write(path.join(fixture.baseline.workdir, "schema.sql"), schema + " ")
  await expect(invoke()).rejects.toThrow("baseline inputs changed")
  await Bun.write(path.join(fixture.baseline.workdir, "schema.sql"), schema)
  const file = Array.from(new Bun.Glob(".checks/generation-cache/*.json").scanSync({ cwd: fixture.baseline.workdir, dot: true, absolute: true }))[0]!
  const original = await Bun.file(file).json()
  await Bun.write(file, JSON.stringify({ ...original, statements: ["CREATE TABLE wrong(id)"] }))
  await expect(invoke()).rejects.toThrow("Cached SQL hash mismatch")
}, 30000)

test("SQL transfer and actual mutation execution work at deep artifact-copy paths", async () => {
  await using dir = await tmpdir()
  const fixture = await prepare(path.join(dir.path, "x".repeat(157 - dir.path.length - 1)))
  expect(fixture.baseline.workdir.length).toBeGreaterThanOrEqual(200)
  const result = await runVerificationWorkspace(fixture.app, fixture.scratch, ["--eval", "import {open} from './support/schema.ts'; const db=await open(); db.run('INSERT INTO item VALUES(1,0)'); db.close()"], 15000, true, false, [fixture.override], undefined, fixture.source)
  expect(result.exitCode).toBe(0)
  expect(result.generationTransfer?.records).toHaveLength(1)
  expect(result.sourceUnchanged).toBe(true)
  expect(result.copyInputsUnchanged).toBe(true)
  expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: result.workdir, dot: true }))).toHaveLength(0)
}, 30000)
