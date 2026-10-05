import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import {
  runSchemaCoverage,
  schemaCoverageCLI,
  schemaCoverageStep,
  schemaRelationScenarios,
  schemaCoverageSummary,
} from "../../script/fixtures/workflow-benchmark/schema-coverage"
import { writeCoverageWitnesses } from "../../script/fixtures/workflow-benchmark/coverage-witness"
import { runCounterexamplePlan } from "../../script/fixtures/workflow-benchmark/counterexample-plan"
import { runContractCounterexamples } from "../../script/fixtures/workflow-benchmark/contract-counterexamples"
import { runRelationCounterexamples } from "../../script/fixtures/workflow-benchmark/relation-counterexamples"

const tables: Parameters<typeof runSchemaCoverage>[2] = [
  {
    name: "parent",
    group: "identity",
    columns: ["id", "name", "amount"],
    primary: ["id"],
    unique: [["name"]],
    foreign: [],
    row: { id: "p", name: "A", amount: 1 },
    invalid: [{ amount: 0 }, { amount: -1 }],
  },
  {
    name: "child",
    group: "identity",
    columns: ["id", "parent_id"],
    primary: ["id"],
    unique: [],
    foreign: [{ columns: ["parent_id"], target: "parent", targetColumns: ["id"], onDelete: "CASCADE" }],
    row: { id: "c", parent_id: "p" },
    invalid: [],
  },
]

test("submission collects CHECK and relationship gaps together, then requires genuine group assertions", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const steps = [{ name: "original-tests", args: ["test", "test/identity.test.ts"], timeoutMs: 30_000 }]
  const failed = await runCounterexamplePlan(input.app, input.scratch, steps, schemaCoverageStep)
  expect(failed.passed).toBe(false)
  expect(failed.steps.map((step) => step.name)).toEqual(["original-tests", "schema-coverage"])
  const diagnostic = JSON.parse(failed.diagnostic!)
  expect(diagnostic.unresolved.map((row: { kind: string }) => row.kind)).toEqual([
    "check",
    "check",
    "foreign",
    "delete",
  ])
  const coverage = await Bun.file(diagnostic.evidence).json()
  expect(coverage.results.map((row: { status: string }) => row.status)).toEqual([
    "survived",
    "survived",
    "detected",
    "survived",
    "survived",
  ])
  expect(coverage.sameInputRevision).toBe(true)
  expect(coverage.diagnostics.entries).toHaveLength(4)
  expect(diagnostic.replayExamples.length).toBeGreaterThan(0)
  expect(JSON.stringify(diagnostic).length).toBeLessThanOrEqual(5500)
  for (const entry of diagnostic.replayExamples) {
    const artifact = await Bun.file(entry.artifact).json()
    expect(entry.example).toEqual({
      databaseGroup: artifact.databaseGroup,
      setup: artifact.setup,
      operation: artifact.operation,
      observe: artifact.observe,
      original: { outcome: artifact.original.outcome, row: artifact.original.row },
      faulty: { outcome: artifact.faulty.outcome, row: artifact.faulty.row },
    })
  }
  for (const entry of coverage.diagnostics.entries as Array<{ artifact: string }>) {
    const witness = await Bun.file(entry.artifact).json()
    const faulty = await Bun.file(witness.faulty.evidence).json()
    // Replay the recorded statements through the real original/faulty helpers.
    // The replay does not call the evaluator's assertions or seed constructors.
    for (const side of [
      { cwd: input.app, expected: witness.original },
      { cwd: faulty.workdir, expected: witness.faulty },
    ]) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `import path from 'node:path';import {pathToFileURL} from 'node:url';
const witness=await Bun.file(process.argv.at(-1)).json();
const {schemaDatabase}=await import(pathToFileURL(path.join(process.cwd(),'support/schema.ts')).href);
using db=await schemaDatabase(witness.databaseGroup);db.exec('PRAGMA foreign_keys=ON');
for(const statement of witness.setup)db.run(statement.sql,statement.parameters);
let rejected=false;
try{db.run(witness.operation.sql,witness.operation.parameters)}catch(error){if(!String(error.code).startsWith('SQLITE_CONSTRAINT'))throw error;rejected=true}
console.log(JSON.stringify({rejected,row:db.query(witness.observe.sql).get(...witness.observe.parameters)}));`,
          entry.artifact,
        ],
        { cwd: side.cwd, stdout: "pipe", stderr: "pipe", timeout: 10000 },
      )
      const [out, err, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ exitCode, signal: child.signalCode, err }).toEqual({ exitCode: 0, signal: null, err: "" })
      expect(JSON.parse(out)).toEqual({ rejected: side.expected.outcome === "rejected", row: side.expected.row })
    }
  }
  await expect(
    writeCoverageWitnesses(path.join(dir.path, "stale-diagnostics"), { ...coverage, inputSHA256: "stale" }),
  ).rejects.toThrow()
  const survivor = coverage.results.find((row: { status: string }) => row.status === "survived")
  const survivorReceipt = await Bun.file(survivor.evidence).json()
  const altered = path.join(dir.path, "altered-evidence")
  const stdout = await Bun.file(path.join(survivorReceipt.evidence, "stdout.log")).text()
  await Bun.write(
    path.join(altered, "stdout.log"),
    stdout
      .split(/\r?\n/)
      .map((line) => {
        if (!line.startsWith("CHECK_PROBE ")) return line
        const trace = JSON.parse(line.slice("CHECK_PROBE ".length))
        trace.trace.operation.sql += " -- different operation"
        return "CHECK_PROBE " + JSON.stringify(trace)
      })
      .join("\n"),
  )
  const tampered = path.join(altered, "result.json")
  await Bun.write(tampered, JSON.stringify({ ...survivorReceipt, evidence: altered }))
  await expect(
    writeCoverageWitnesses(path.join(dir.path, "mismatched-operation"), {
      ...coverage,
      results: [{ ...survivor, evidence: tampered }],
    }),
  ).rejects.toThrow()
  await Bun.write(path.join(altered, "stdout.log"), stdout)
  await Bun.write(tampered, JSON.stringify({ ...survivorReceipt, evidence: altered, signalCode: "SIGTERM" }))
  await expect(
    writeCoverageWitnesses(path.join(dir.path, "interrupted-probe"), {
      ...coverage,
      results: [{ ...survivor, evidence: tampered }],
    }),
  ).rejects.toThrow()
  const many = schemaCoverageSummary({
    ...coverage,
    evidence: diagnostic.evidence,
    exitCode: 1,
    results: Array.from({ length: 300 }, () => coverage.results[0]),
  })
  expect(JSON.stringify(many).length).toBeLessThan(5500)
  expect(many.diagnostics).toBe(coverage.diagnostics.index)
  expect(many.unresolved).toEqual([])
  expect("unresolvedInArtifact" in many && many.unresolvedInArtifact).toBe(300)
  const file = path.join(input.app, "test/identity.test.ts")
  await Bun.write(
    file,
    (await Bun.file(file).text()).replace(
      "// boundaries",
      `
    expect(()=>db.run("UPDATE parent SET amount=0 WHERE id='p'")).toThrow();
    expect(()=>db.run("UPDATE parent SET amount=-1 WHERE id='p'")).toThrow();
    expect(()=>db.run("INSERT INTO child VALUES ('c','missing')")).toThrow();
    db.run("INSERT INTO child VALUES ('c','p')");db.run("DELETE FROM parent WHERE id='p'");
    expect(db.query("SELECT * FROM child").all()).toEqual([]);
  `,
    ),
  )
  const passed = await runCounterexamplePlan(input.app, input.scratch, steps, schemaCoverageStep)
  expect(passed.passed).toBe(true)
  const receipt = await Bun.file(passed.evidence).json()
  expect(receipt.steps.at(-1).command.slice(1)).toEqual(schemaCoverageStep.args)
  expect(receipt.sameInputRevision).toBe(true)
  expect(receipt.notRun).toEqual([])
  const appended = [schemaCoverageStep, { ...schemaCoverageStep, name: "schema-repeat" }]
  const combined = await runCounterexamplePlan(input.app, input.scratch, steps, appended)
  expect(combined.passed).toBe(true)
  expect(combined.steps.map((step) => step.name)).toEqual(["original-tests", "schema-coverage", "schema-repeat"])
  expect(combined.notRun).toEqual([])
  const combinedReceipt = await Bun.file(combined.evidence).json()
  expect(new Set(combinedReceipt.steps.map((step: { inputSHA256: string }) => step.inputSHA256)).size).toBe(1)
  for (const step of combinedReceipt.steps.slice(1)) {
    expect(step.commandExitCode).toBe(0)
    expect(step.signalCode).toBeNull()
    expect(step.sourceUnchanged).toBe(true)
    expect(
      (await Bun.file(step.coverage).json()).results.every((row: { status: string }) => row.status === "detected"),
    ).toBe(true)
  }
  const stopped = await runCounterexamplePlan(input.app, input.scratch, steps, [
    schemaCoverageStep,
    { name: "native-failure", args: ["--eval", "process.exit(1)"], timeoutMs: 10000 },
    { ...schemaCoverageStep, name: "must-not-run" },
  ])
  expect(stopped.passed).toBe(false)
  expect(stopped.steps.map((step) => step.name)).toEqual(["original-tests", "schema-coverage", "native-failure"])
  expect(stopped.notRun).toEqual(["must-not-run"])
  await expect(
    runCounterexamplePlan(input.app, input.scratch, steps, [schemaCoverageStep, schemaCoverageStep]),
  ).rejects.toThrow()
  // An unrelated failing test remains mandatory even with group-scoped mutants.
  await Bun.write(
    path.join(input.app, "test/unrelated.test.ts"),
    "import {test,expect} from 'bun:test';test('unrelated',()=>expect(1).toBe(2));",
  )
  const baseline = await runSchemaCoverage(input.app, input.scratch, tables)
  expect(baseline.passed).toBe(false)
  expect(baseline.results.every((row) => row.status === "not_started")).toBe(true)
  const failedBase = await runCounterexamplePlan(
    input.app,
    input.scratch,
    [{ name: "all-tests", args: ["test"], timeoutMs: 30000 }],
    appended,
  )
  expect(failedBase.passed).toBe(false)
  expect(failedBase.steps.map((step) => step.name)).toEqual(["all-tests"])
  expect(failedBase.notRun).toEqual(["schema-coverage", "schema-repeat"])
}, 120_000)

test("explicit group selection rejects ambiguous, missing and escaping mappings", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  await expect(
    runContractCounterexamples(input.app, input.scratch, tables, {
      testFiles: [],
      testFilesByTable: { parent: ["test/identity.test.ts"], child: ["test/identity.test.ts"] },
    }),
  ).rejects.toThrow("one explicit")
  await expect(
    runContractCounterexamples(input.app, input.scratch, tables, {
      testFilesByTable: { parent: ["test/identity.test.ts"] },
    }),
  ).rejects.toThrow()
  await expect(
    runRelationCounterexamples(input.app, input.scratch, schemaRelationScenarios(tables), {
      testFilesByTable: { parent: ["test/identity.test.ts"] },
    }),
  ).rejects.toThrow()
  await expect(
    runRelationCounterexamples(input.app, input.scratch, schemaRelationScenarios(tables), {
      testFilesByTable: { parent: ["test/identity.test.ts"], child: ["test/../../escape.test.ts"] },
    }),
  ).rejects.toThrow()
})

async function prepare(root: string) {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/schema/scratch")
  await mkdir(path.join(app, "node_modules"), { recursive: true })
  await mkdir(scratch, { recursive: true })
  await Bun.write(
    path.join(app, "migrations/schema.sql"),
    "CREATE TABLE parent(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,amount INTEGER CHECK(amount>0));CREATE UNIQUE INDEX ix ON parent(name);CREATE TABLE child(id TEXT PRIMARY KEY NOT NULL,parent_id TEXT NOT NULL,FOREIGN KEY(parent_id) REFERENCES parent(id) ON DELETE CASCADE);",
  )
  await Bun.write(
    path.join(app, "support/schema.ts"),
    `import path from 'node:path';import {Database} from 'bun:sqlite';
export async function schemaDatabase(_group:string){const db=new Database(':memory:');db.exec('PRAGMA foreign_keys=ON');const out=path.join(import.meta.dir,'../migrations');const entry={tag:'schema'};
db.exec(await Bun.file(path.join(out, \`\${entry.tag}.sql\`)).text());return db;}`,
  )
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
  await Bun.write(path.join(app, "support/contract.ts"), `export const tables=${JSON.stringify(tables)}`)
  await Bun.write(path.join(app, "support/verification-binding.json"), JSON.stringify({ schemaScratch: scratch }))
  await Bun.write(path.join(app, "support/check-schema-coverage.ts"), schemaCoverageCLI)
  await Bun.write(
    path.join(app, "test/identity.test.ts"),
    `import {test,expect} from 'bun:test';import {schemaDatabase} from '../support/schema';
test('schema',async()=>{using db=await schemaDatabase('all');db.run("INSERT INTO parent VALUES ('p','A',1)");expect(()=>db.run("INSERT INTO parent VALUES ('new','A',1)")).toThrow();
// boundaries
});`,
  )
  return { app, scratch }
}
