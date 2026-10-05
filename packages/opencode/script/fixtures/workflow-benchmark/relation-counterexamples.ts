import assert from "node:assert/strict"
import path from "node:path"
import { lstat, realpath } from "node:fs/promises"
import { instrumentGeneratedSchema } from "./contract-counterexamples"
import type { relationScenario } from "./relation-probe"
import type { SchemaDatabaseGroup } from "./schema-scope"
import { runVerificationWorkspace } from "./verification-workspace"
import type { VerificationInputScope } from "./input-scope"

// Experimental generated-schema boundary. Every mutant gets a fresh verified
// workspace; a bad fixture, unrelated rejection, timeout or test crash is not a
// detected defect. No Worker implementation or durable test is supplied here.
export async function runRelationCounterexamples(
  project: string,
  scratch: string,
  scenarios: ReturnType<typeof relationScenario>[],
  options: { concurrency?: number; budgetMs?: number; testTimeoutMs?: number; testFiles?: string[]; testFilesByTable?: Record<string, string[]>; generatedGroup?: SchemaDatabaseGroup; inputScope?: VerificationInputScope } = {},
) {
  const generatedGroup = options.generatedGroup ?? "all"
  const generationOptions = Bun.file(path.join(project, "support/schema-generation-options.json"))
  const transferGeneration = await generationOptions.exists() && (await generationOptions.json()).acrossCopies === true
  assert.ok(["all", "identity", "stock", "commerce", "operations"].includes(generatedGroup))
  const concurrency = options.concurrency ?? 4
  const budget = options.budgetMs ?? 240_000
  const testTimeout = options.testTimeoutMs ?? 30_000
  const testFiles = options.testFiles ?? []
  const testFilesByTable = options.testFilesByTable
  assert.ok(!testFilesByTable || !options.testFiles, "Choose one explicit test selection mode")
  if (testFilesByTable) {
    assert.ok(scenarios.every(scenario => testFilesByTable[scenario.relation.table]?.length))
    assert.ok(Object.values(testFilesByTable).every(files => files.length && new Set(files).size === files.length))
  }
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4)
  assert.ok(Number.isInteger(budget) && budget >= 5_000 && budget <= 300_000)
  assert.ok(Number.isInteger(testTimeout) && testTimeout >= 100 && testTimeout <= 60_000)
  assert.ok(
    scenarios.length &&
      new Set(scenarios.map((scenario) => JSON.stringify(scenario.relation))).size === scenarios.length,
  )
  assert.equal(new Set(testFiles).size, testFiles.length)
  const app = await realpath(project)
  for (const file of new Set([...testFiles, ...Object.values(testFilesByTable ?? {}).flat()])) {
    assert.ok(/^test\/(?:[^/]+\/)*[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && !file.includes("\\"))
    const target = path.resolve(app, file)
    const relative = path.relative(app, target)
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative))
    assert.ok((await lstat(target)).isFile() && (await realpath(target)) === target)
  }
  // Trusted checking code must be the exact current evaluator, frozen with the
  // app copy rather than imported live from a possibly changing repository.
  for (const file of ["sql-counterexample.ts", "relation-probe.ts"]) {
    assert.equal(
      await Bun.file(path.join(app, "support", file)).text(),
      await Bun.file(path.join(import.meta.dir, file)).text(),
      `Evaluator differs: ${file}`,
    )
  }
  const text = await Bun.file(path.join(app, "support/schema.ts")).text()
  instrumentGeneratedSchema(text, scenarios[0]!.relation)
  const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex")
  // Expanded independent ancestor trees exceed Windows' command-line limit.
  // Pass one immutable, content-addressed artifact instead of inline JSON.
  const input = JSON.stringify(scenarios)
  const scenariosSHA256 = new Bun.CryptoHasher("sha256").update(input).digest("hex")
  const artifact = await realpath(scratch)
  const relative = path.relative(path.dirname(app), artifact)
  const fromApp = path.relative(app, artifact)
  assert.ok(
    path.basename(artifact) === "scratch" &&
      relative &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative) &&
      fromApp.startsWith(".."),
    "Relation artifact must be outside app in its workspace",
  )
  const file = path.join(artifact, `relations-${crypto.randomUUID()}.json`)
  await Bun.write(file, input)
  const started = Date.now()
  const baseline = await runVerificationWorkspace(
    app,
    scratch,
    ["--eval", relationCLI, JSON.stringify({ file, scenariosSHA256, testTimeout, generatedGroup })],
    Math.min(budget, testTimeout + 10_000),
    true,
    true,
    [],
    options.inputScope,
  )
  const results: Array<{
    relation: ReturnType<typeof relationScenario>["relation"]
    status: string
    evidence?: string
    elapsedMs?: number
    detail?: string
  }> = []
  const state = { next: 0 }
  const workers =
    baseline.exitCode === 0
      ? await Promise.allSettled(
          Array.from({ length: concurrency }, async () => {
            while (state.next < scenarios.length) {
              const index = state.next++
              const scenario = scenarios[index]!
              const timeout = Math.min(started + budget - Date.now(), testTimeout + 10_000)
              if (timeout < 3_000) {
                results[index] = {
                  relation: scenario.relation,
                  status: "not_started",
                  detail: "Shared budget exhausted",
                }
                continue
              }
              const result = await runVerificationWorkspace(
                app,
                scratch,
                [
                  "--eval",
                  relationCLI,
                  JSON.stringify({
                    file,
                    generatedGroup,
                    scenariosSHA256,
                    index,
                    mutant: true,
                    testTimeout: Math.min(testTimeout, timeout - 2_000),
                    testFiles: testFilesByTable?.[scenario.relation.table] ?? testFiles,
                  }),
                ],
                timeout,
                true,
                true,
                [{ file: "support/schema.ts", sha256, text: instrumentGeneratedSchema(text, scenario.relation) }],
                options.inputScope,
                transferGeneration ? path.join(baseline.evidence, "result.json") : undefined,
              )
              const marker = (await Bun.file(path.join(result.evidence, "stdout.log")).text())
                .trim()
                .split(/\r?\n/)
                .at(-1)
              const valid =
                result.sourceUnchanged &&
                result.copyInputsUnchanged &&
                result.unexpectedCreatedFiles.length === 0 &&
                result.inputSHA256 === baseline.inputSHA256
              const status =
                valid && marker === "RELATION_DETECTED" && result.exitCode === 0
                  ? "detected"
                  : valid && marker === "RELATION_SURVIVED" && result.commandExitCode === 1 && !result.signalCode
                    ? "survived"
                    : "invalid"
              results[index] = {
                relation: scenario.relation,
                status,
                evidence: path.join(result.evidence, "result.json"),
                elapsedMs: result.elapsedMs,
              }
            }
          }),
        )
      : []
  const errors = workers.flatMap((worker) => (worker.status === "rejected" ? [String(worker.reason)] : []))
  for (const [index, scenario] of scenarios.entries())
    if (!results[index])
      results[index] = {
        relation: scenario.relation,
        status: baseline.exitCode === 0 ? "invalid" : "not_started",
        detail:
          baseline.exitCode === 0 ? errors.join("; ") || "Missing result" : "Original runtime or tests failed baseline",
      }
  const scenariosUnchanged = (await Bun.file(file).text()) === input
  const passed =
    scenariosUnchanged &&
    baseline.exitCode === 0 &&
    results.length === scenarios.length &&
    results.every((result) => result.status === "detected")
  const report = {
    passed,
    baseline: path.join(baseline.evidence, "result.json"),
    inputSHA256: baseline.inputSHA256,
    scenariosSHA256,
    generatedGroup,
    scenariosUnchanged,
    scenarioInput: file,
    concurrency,
    budgetMs: budget,
    testFiles,
    testFilesByTable,
    baselineTests: "full suite",
    elapsedMs: Date.now() - started,
    errors,
    results,
    scope:
      "Specified generated-schema key, required-column, foreign-key, delete-action and unique mutations with isolated behavioral probes; not all possible defects, shipped migration coverage, model repair or independent semantic review.",
  }
  await Bun.write(path.join(baseline.evidence, "scenarios.json"), JSON.stringify(scenarios, null, 2))
  const evidence = path.join(baseline.evidence, "relations.json")
  await Bun.write(evidence, JSON.stringify(report, null, 2))
  return { ...report, evidence, exitCode: passed ? 0 : 1 }
}

const relationCLI = `
import assert from 'node:assert/strict';import path from 'node:path';import {pathToFileURL} from 'node:url';
const input=JSON.parse(process.argv.at(-1));
const raw=await Bun.file(input.file).text();
assert.equal(new Bun.CryptoHasher('sha256').update(raw).digest('hex'),input.scenariosSHA256,'Relation input changed');
const scenarios=JSON.parse(raw);
if(input.mutant)assert.ok(Number.isInteger(input.index)&&input.index>=0&&input.index<scenarios.length);
const {schemaDatabase}=await import(pathToFileURL(path.join(process.cwd(),'support/schema.ts')).href);
const {verifyRelationProbe}=await import(pathToFileURL(path.join(process.cwd(),'support/relation-probe.ts')).href);
const db=await schemaDatabase(input.generatedGroup);
try {for(const scenario of input.mutant?[scenarios[input.index]]:scenarios) console.log('RELATION_PROBE '+JSON.stringify(verifyRelationProbe(db,scenario,!!input.mutant)));}finally{db.close();}
const child=Bun.spawn([process.execPath,'test','--timeout',String(input.testTimeout),...(input.testFiles??[]).map(file=>'./'+file)],{cwd:process.cwd(),stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:input.testTimeout});
const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
process.stdout.write(out);process.stdout.write(err);
const tests=out+'\\n'+err;
const pass=code===0&&!child.signalCode&&/\\b[1-9]\\d* pass\\b/.test(tests);
const detected=code===1&&!child.signalCode&&/\\b[1-9]\\d* fail\\b/.test(tests)&&!/\\b[1-9]\\d* errors?\\b|timed out|timeout exceeded/i.test(tests);
const ok=input.mutant?detected:pass;
console.log(input.mutant?(ok?'RELATION_DETECTED':pass?'RELATION_SURVIVED':'RELATION_INVALID'):(ok?'RELATION_BASELINE_OK':'RELATION_INVALID'));
process.exitCode=ok?0:1;
`
