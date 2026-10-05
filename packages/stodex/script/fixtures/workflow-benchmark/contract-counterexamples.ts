import assert from "node:assert/strict"
import path from "node:path"
import { lstat, mkdir, readdir, realpath } from "node:fs/promises"
import { allowSQLCounterexample } from "./sql-counterexample"
import type { SQLRelation } from "./sql-counterexample"
import type { SchemaDatabaseGroup } from "./schema-scope"
import { runVerificationWorkspace } from "./verification-workspace"
import type { VerificationInputScope } from "./input-scope"

type Row = Record<string, string | number | null>
export type CounterexampleTable = { name: string; columns: string[]; primary: string[]; row: Row; invalid: Row[] }

// Public invalid examples drive the experiment. No implementation, hidden test
// answers, new Agent permissions or independent-review replacement is supplied.
export async function runContractCounterexamples(
  project: string,
  scratch: string,
  tables: CounterexampleTable[],
  options: { concurrency?: number; budgetMs?: number; testTimeoutMs?: number; testFiles?: string[]; testFilesByTable?: Record<string, string[]>; source?: "delivered" | "generated"; generatedGroup?: SchemaDatabaseGroup; inputScope?: VerificationInputScope } = {},
) {
  const source = options.source ?? "delivered"
  const generationOptions = Bun.file(path.join(project, "support/schema-generation-options.json"))
  const transferGeneration = source === "generated" && await generationOptions.exists() && (await generationOptions.json()).acrossCopies === true
  assert.ok(source === "delivered" || source === "generated")
  const generatedGroup = options.generatedGroup ?? "all"
  assert.ok(["all", "identity", "stock", "commerce", "operations"].includes(generatedGroup))
  assert.ok(source === "generated" || options.generatedGroup === undefined, "Delivered migrations always use the full database")
  const concurrency = options.concurrency ?? 4
  const budget = options.budgetMs ?? 240_000
  const testTimeout = options.testTimeoutMs ?? 30_000
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4)
  assert.ok(Number.isInteger(budget) && budget >= 5_000 && budget <= 300_000)
  assert.ok(Number.isInteger(testTimeout) && testTimeout >= 100 && testTimeout <= 60_000)
  // A caller may name the durable regression suite to avoid rerunning unrelated
  // expensive generators for every mutant. Baseline always runs the full suite.
  // Missing/mis-scoped files fail closed; the suite remains model-authored.
  const testFiles = options.testFiles ?? []
  const testFilesByTable = options.testFilesByTable
  assert.ok(!testFilesByTable || !options.testFiles, "Choose one explicit test selection mode")
  if (testFilesByTable) {
    assert.deepEqual(Object.keys(testFilesByTable).sort(), tables.map(table => table.name).sort())
    assert.ok(Object.values(testFilesByTable).every(files => files.length && new Set(files).size === files.length))
  }
  assert.equal(new Set(testFiles).size, testFiles.length)
  const app = await realpath(project)
  for (const file of new Set([...testFiles, ...Object.values(testFilesByTable ?? {}).flat()])) {
    assert.ok(/^test\/(?:[^/]+\/)*[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && !file.includes("\\"))
    const target = path.resolve(app, file)
    const relative = path.relative(app, target)
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative))
    assert.ok((await lstat(target)).isFile() && (await realpath(target)) === target)
  }
  assert.ok(tables.length && new Set(tables.map((table) => table.name)).size === tables.length)
  const cases = tables.flatMap((table) =>
    table.invalid.map((patch, index) => {
      assert.ok(table.primary.length && table.primary.every((column) => column in table.row))
      assert.ok(Object.keys(patch).length && Object.keys(patch).every((column) => table.columns.includes(column)))
      return { id: `${table.name}:${index}`, table: table.name, patch }
    }),
  )
  assert.ok(cases.length)
  const started = Date.now()
  const deadline = started + budget
  const inputs = await Promise.all(
    (source === "generated"
      ? ["support/schema.ts"]
      : (await readdir(path.join(project, "migrations"))).filter((file) => file.endsWith(".sql")).map(file => path.join("migrations", file)))
      .map(async (file) => {
        const text = await Bun.file(path.join(project, file)).text()
        return {
          file,
          text,
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
        }
      }),
  )
  assert.ok(inputs.length)
  if (source === "generated") {
    assert.ok(await Bun.file(path.join(project,"support/sql-counterexample.ts")).exists())
    // This is a boundary adapter for the supplied helper, not a TypeScript
    // rewriter. Reject a different helper rather than silently testing no fault.
    instrumentGeneratedSchema(inputs[0]!.text, cases[0]!)
  }
  const baseline = await runVerificationWorkspace(
    project,
    scratch,
    [
      "--eval",
      counterexampleCLI,
      JSON.stringify({ tables, source, generatedGroup, mode: "baseline", testTimeout: Math.min(testTimeout, budget - 2_000) }),
    ],
    Math.min(budget, testTimeout + 10_000),
    true,
    true,
    [],
    options.inputScope,
  )
  const evidence = path.join(
    path.dirname(baseline.evidence),
    `c-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
  )
  await mkdir(evidence)
  await Bun.write(path.join(evidence, "contract.json"), JSON.stringify(tables, null, 2))
  const results: Array<{
    id: string
    table: string
    patch: Row
    status: string
    evidence?: string
    detail?: string
    elapsedMs?: number
  }> = []
  const state = { next: 0 }
  const workers =
    baseline.exitCode === 0
      ? await Promise.allSettled(
          Array.from({ length: concurrency }, async () => {
            while (state.next < cases.length) {
              const index = state.next++
              const item = cases[index]!
              const timeout = Math.min(deadline - Date.now(), testTimeout + 10_000)
              if (timeout < 3_000) {
                results[index] = { ...item, status: "not_started", detail: "Shared budget exhausted" }
                continue
              }
              const overrides = inputs.flatMap((input) => {
                if (source === "generated") return [{ ...input, text: instrumentGeneratedSchema(input.text, item) }]
                const changed = allowSQLCounterexample(input.text, item.table, item.patch)
                return changed.checks ? [{ ...input, text: changed.sql }] : []
              })
              if (!overrides.length) {
                results[index] = { ...item, status: "unsupported", detail: "No CHECK in delivered SQL for this table" }
                continue
              }
              const result = await runVerificationWorkspace(
                project,
                scratch,
                [
                  "--eval",
                  counterexampleCLI,
                  JSON.stringify({
                    tables,
                    source,
                    generatedGroup,
                    mode: "mutant",
                    target: item,
                    testTimeout: Math.min(testTimeout, timeout - 2_000),
                    testFiles: testFilesByTable?.[item.table] ?? testFiles,
                  }),
                ],
                timeout,
                true,
                true,
                overrides,
                options.inputScope,
                transferGeneration ? path.join(baseline.evidence, "result.json") : undefined,
              )
              const stdout = await Bun.file(path.join(result.evidence, "stdout.log")).text()
              const summary = stdout.trim().split(/\r?\n/).at(-1)
              const status =
                result.sourceUnchanged &&
                result.copyInputsUnchanged &&
                result.unexpectedCreatedFiles.length === 0 &&
                result.inputSHA256 === baseline.inputSHA256
                  ? summary === "COUNTEREXAMPLE_DETECTED" && result.exitCode === 0
                    ? "detected"
                    : summary === "COUNTEREXAMPLE_SURVIVED" && result.commandExitCode === 1 && !result.signalCode
                      ? "survived"
                      : "invalid"
                  : "invalid"
              results[index] = {
                ...item,
                status,
                evidence: path.join(result.evidence, "result.json"),
                elapsedMs: result.elapsedMs,
              }
            }
          }),
        )
      : []
  // Join all owned subprocess work even if one copy fails to prepare. Missing
  // entries remain invalid; a partial result can never become a coverage PASS.
  const errors = workers.flatMap((worker) => (worker.status === "rejected" ? [String(worker.reason)] : []))
  if (baseline.exitCode === 0)
    for (const [index, item] of cases.entries())
      if (!results[index])
        results[index] = { ...item, status: "invalid", detail: errors.join("; ") || "Missing result" }
  if (baseline.exitCode !== 0)
    results.push(
      ...cases.map((item) => ({
        ...item,
        status: "not_started",
        detail: "Original runtime or tests failed the baseline control",
      })),
    )
  const passed =
    baseline.exitCode === 0 &&
    results.length === cases.length &&
    results.every((result) => result.status === "detected")
  const report = {
    passed,
    baseline: path.join(baseline.evidence, "result.json"),
    inputSHA256: baseline.inputSHA256,
    contractSHA256: new Bun.CryptoHasher("sha256").update(JSON.stringify(tables)).digest("hex"),
    concurrency,
    source,
    generatedGroup,
    budgetMs: budget,
    testFiles,
    testFilesByTable,
    baselineTests: "full suite",
    elapsedMs: Date.now() - started,
    errors,
    results,
    scope: source === "generated"
      ? "Generated-schema CHECK regressions from supplied public invalid examples; actual Drizzle generation and model-authored tests. Does not prove foreign-key/delete/unique coverage, all values, shipped migrations, or semantic review."
      : "Delivered-migration CHECK regressions from every supplied public invalid example. Does not prove other requirements, generated-schema coverage, all values, or semantic review.",
  }
  await Bun.write(path.join(evidence, "report.json"), JSON.stringify(report, null, 2))
  return { ...report, evidence: path.join(evidence, "report.json"), exitCode: passed ? 0 : 1 }
}

export function instrumentGeneratedSchema(text: string, target: { table: string; patch: Row } | SQLRelation) {
  const expressions = ["db.exec(await Bun.file(path.join(out, `${entry.tag}.sql`)).text())", "db.exec(statement)"]
  const matches = expressions.filter(expression => text.includes(expression))
  assert.equal(matches.length, 1, "Unsupported generated-schema helper")
  const expression = matches[0]!
  assert.equal(text.split(expression).length, 2, "Unsupported generated-schema helper")
  assert.ok(!text.includes("allowSQLCounterexample") && !text.includes("changeSQLRelation"), "Generated-schema helper is already instrumented")
  const name = "kind" in target ? "changeSQLRelation" : "allowSQLCounterexample"
  const args = "kind" in target ? JSON.stringify(target) : `${JSON.stringify(target.table)}, ${JSON.stringify(target.patch)}`
  return `import { ${name} } from "./sql-counterexample"\n` + text.replace(
    expression,
    `db.exec(${name}(${expression === "db.exec(statement)" ? "statement" : "await Bun.file(path.join(out, `${entry.tag}.sql`)).text()"}, ${args}).sql)`,
  )
}

// Kept outside the product/test tree. The child executes the actual product's
// migration loader and then the actual shipped tests; it adds no test assertions.
const counterexampleCLI = `
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const input=JSON.parse(process.argv.at(-1));
const db=input.source==='generated'
 ? await (await import(pathToFileURL(path.join(process.cwd(),'support/schema.ts')).href)).schemaDatabase(input.generatedGroup)
 : (await import(pathToFileURL(path.join(process.cwd(),'src/store.ts')).href)).openDatabase(':memory:');
const quote=value=>String.fromCharCode(34)+value.split(String.fromCharCode(34)).join(String.fromCharCode(34,34))+String.fromCharCode(34);
try {
 db.exec('PRAGMA foreign_keys=ON');
 const setup=[];
 for(const table of input.tables){
  const columns=Object.keys(table.row);
  const statement={sql:'INSERT INTO '+quote(table.name)+' ('+columns.map(quote).join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')',parameters:Object.values(table.row)};
  db.run(statement.sql,statement.parameters);setup.push(statement);
 }
 const cases=input.mode==='baseline'?input.tables.flatMap(table=>table.invalid.map((patch,index)=>({id:table.name+':'+index,table:table.name,patch}))):[input.target];
 for(const item of cases){
  const table=input.tables.find(table=>table.name===item.table);
  const columns=Object.keys(item.patch);
  const statement={sql:'UPDATE '+quote(table.name)+' SET '+columns.map(column=>quote(column)+'=?').join(',')+' WHERE '+table.primary.map(column=>quote(column)+' IS ?').join(' AND '),parameters:[...Object.values(item.patch),...table.primary.map(column=>table.row[column])]};
  const observe={sql:'SELECT * FROM '+quote(table.name)+' WHERE '+table.primary.map(column=>quote(column)+' IS ?').join(' AND '),parameters:table.primary.map(column=>table.row[column])};
  const update=()=>db.run(statement.sql,statement.parameters);
  db.exec('SAVEPOINT counterexample');
  try {
   if(input.mode==='baseline')assert.throws(update,error=>String(error.code).startsWith('SQLITE_CONSTRAINT'));
   else assert.equal(update().changes,1,'Mutant must actually admit the declared invalid row');
   console.log('CHECK_PROBE '+JSON.stringify({key:item.id,outcome:input.mode==='baseline'?'rejected':'accepted',trace:{setup,operation:statement,observe,after:db.query(observe.sql).get(...observe.parameters)}}));
  } finally {db.exec('ROLLBACK TO counterexample; RELEASE counterexample');}
 }
} finally {db.close();}
const child=Bun.spawn([process.execPath,'test','--timeout',String(input.testTimeout),...(input.testFiles??[]).map(file=>'./'+file)],{cwd:process.cwd(),stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:input.testTimeout});
const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
process.stdout.write(out); process.stdout.write(err);
const tests=out+'\\n'+err;
const pass=code===0&&!child.signalCode&&/\\b[1-9]\\d* pass\\b/.test(tests);
const detected=code===1&&!child.signalCode&&/\\b[1-9]\\d* fail\\b/.test(tests)&&!/\\b[1-9]\\d* errors?\\b|timed out|timeout exceeded/i.test(tests);
const ok=input.mode==='baseline'?pass:detected;
console.log(input.mode==='baseline'?(ok?'COUNTEREXAMPLE_BASELINE_OK':'COUNTEREXAMPLE_INVALID'):(ok?'COUNTEREXAMPLE_DETECTED':pass?'COUNTEREXAMPLE_SURVIVED':'COUNTEREXAMPLE_INVALID'));
process.exitCode=ok?0:1;
`
