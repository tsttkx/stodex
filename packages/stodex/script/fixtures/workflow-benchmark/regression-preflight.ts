import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, readdir } from "node:fs/promises"

// Experimental public-contract checks, run only inside a disposable verification
// copy. These are selected counterexamples, not a measure of complete coverage.
export async function runRegressionPreflight(project: string, scratch: string) {
  assert.equal(path.basename(project), "app")
  assert.match(path.basename(path.dirname(project)), /^v-[a-f0-9]{12}$/)
  assert.equal(path.basename(path.dirname(path.dirname(project))), "evidence")
  assert.equal(path.basename(scratch), "scratch")
  const evidence = path.resolve(scratch, "../evidence", `r-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`)
  await mkdir(evidence)
  const started = Date.now()
  const deadline = started + 240_000
  const baseline = await command(project, ["test", "--timeout", "60000"], path.join(evidence, "baseline.log"), deadline)
  const results: Array<{ name: string; status: string; detail?: string; testsExitCode?: number | null }> = []
  if (baseline.exitCode !== 0) {
    results.push({ name: "baseline", status: "invalid", detail: "Unmodified shipped tests must pass first" })
  }
  const migrations = await readdir(path.join(project, "migrations"))
  const inputs = await Promise.all(
    ["src/store.ts", ...migrations.filter((file) => file.endsWith(".sql")).map((file) => `migrations/${file}`)].map(
      async (file) => ({ file, text: await Bun.file(path.join(project, file)).text() }),
    ),
  )
  const cases = ["payment-reference", "refund-reference", "outside-cwd"]
  if (baseline.exitCode === 0)
    for (const name of cases) {
      const table = name === "payment-reference" ? "payments" : "refunds"
      const changed = inputs.flatMap((input) => {
        const text =
          name === "outside-cwd"
            ? input.file === "src/store.ts"
              ? input.text.replace(/\bimport\.meta\.(?:dirname|dir)\b/g, '(process.cwd() + "/src")')
              : input.text
            : input.file.endsWith(".sql")
              ? input.text.replace(
                  new RegExp(
                    `CREATE\\s+UNIQUE\\s+INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:\x60[^\x60]+\x60|"[^"]+"|\\[[^\\]]+\\]|[\\w]+)\\s+ON\\s+[\x60"\\[]?${table}[\x60"\\]]?\\s*\\(\\s*[\x60"\\[]?external_ref[\x60"\\]]?\\s*\\)`,
                    "gi",
                  ),
                  (statement) => statement.replace(/CREATE\s+UNIQUE\s+INDEX/i, "CREATE INDEX"),
                )
              : input.text
        return text === input.text ? [] : [{ ...input, changed: text }]
      })
      if (!changed.length) {
        results.push({
          name,
          status: "unsupported",
          detail: "No supported semantic mutation site; do not claim coverage",
        })
        continue
      }
      const original = await command(
        project,
        ["--eval", probe, project, name, "original"],
        path.join(evidence, `${name}-original.log`),
        deadline,
        name === "outside-cwd" ? path.dirname(project) : project,
      )
      if (original.exitCode !== 0) {
        results.push({ name, status: "invalid", detail: "Original contract behavior did not pass the control" })
        continue
      }
      try {
        for (const input of changed) await Bun.write(path.join(project, input.file), input.changed)
        await Bun.write(
          path.join(evidence, `${name}-mutation.json`),
          JSON.stringify(
            changed.map((input) => ({ file: input.file, before: hash(input.text), after: hash(input.changed) })),
            null,
            2,
          ),
        )
        const valid = await command(
          project,
          ["--eval", probe, project, name, "mutated"],
          path.join(evidence, `${name}-mutant.log`),
          deadline,
        )
        const external =
          name === "outside-cwd"
            ? await command(
                project,
                ["--eval", probe, project, name, "mutated"],
                path.join(evidence, `${name}-outside.log`),
                deadline,
                path.dirname(project),
              )
            : undefined
        if (
          valid.exitCode !== 0 ||
          external?.exitCode === 0 ||
          external?.notStarted ||
          valid.signalCode ||
          external?.signalCode
        ) {
          results.push({
            name,
            status: "invalid",
            detail: "Mutation did not demonstrate the intended behavioral defect",
          })
          continue
        }
        const checked = await command(
          project,
          ["test", "--timeout", "60000"],
          path.join(evidence, `${name}-tests.log`),
          deadline,
        )
        const tests = await Bun.file(checked.log).text()
        const status = checked.signalCode
          ? "invalid"
          : checked.exitCode === 0
            ? "survived"
            : checked.exitCode === 1 && /\b[1-9]\d* fail\b/.test(tests)
              ? "detected"
              : "invalid"
        results.push({ name, status, testsExitCode: checked.exitCode })
      } finally {
        for (const input of changed) await Bun.write(path.join(project, input.file), input.text)
      }
    }
  for (const input of inputs)
    assert.equal(await Bun.file(path.join(project, input.file)).text(), input.text, "Mutation was not restored")
  const restored = await command(project, ["test", "--timeout", "60000"], path.join(evidence, "restored.log"), deadline)
  const passed =
    baseline.exitCode === 0 &&
    restored.exitCode === 0 &&
    results.length === cases.length &&
    results.every((result) => result.status === "detected")
  const report = {
    passed,
    results,
    baseline,
    restored,
    elapsedMs: Date.now() - started,
    scope:
      "Selected public contract counterexamples only. Unsupported and invalid mutations are unresolved, never covered. Independent semantic review remains mandatory.",
  }
  await Bun.write(path.join(evidence, "report.json"), JSON.stringify(report, null, 2))
  return { ...report, evidence: path.join(evidence, "report.json"), exitCode: passed ? 0 : 1 }
}

async function command(project: string, args: string[], log: string, deadline: number, cwd = project) {
  const timeout = Math.min(60_000, deadline - Date.now())
  if (timeout <= 0) {
    await Bun.write(log, "Regression preflight budget exhausted; command not started.\n")
    return { exitCode: null, signalCode: null, log, notStarted: true }
  }
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(log, stdout + stderr)
  return { exitCode, signalCode: child.signalCode, log, notStarted: false }
}

function hash(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex")
}

const probe = `import assert from 'node:assert/strict'; import path from 'node:path'; import {pathToFileURL} from 'node:url';
const [project,name,variant]=process.argv.slice(-3);
const store=await import(pathToFileURL(path.join(project,'src/store.ts')).href);
const db=store.openDatabase(':memory:');
try {
 assert.equal(db.query("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'").get().n,17);
 if(name!=='outside-cwd') {
  const {seed}=await import(pathToFileURL(path.join(project,'src/seed.ts')).href); seed(db);
  const table=name==='payment-reference'?'payments':'refunds';
  const row=db.query('SELECT * FROM '+table+' LIMIT 1').get(); assert.ok(row);
  const insert=db.query('INSERT INTO '+table+' ('+Object.keys(row).map(key=>'"'+key.replaceAll('"','""')+'"').join(',')+') VALUES ('+Object.keys(row).map(()=>'?').join(',')+')');
  const values={...row,id:'regression-'+crypto.randomUUID(),external_ref:'regression-'+crypto.randomUUID()};
  insert.run(...Object.values(values)); values.id='regression-'+crypto.randomUUID();
  let rejected=false; try {insert.run(...Object.values(values))} catch {rejected=true}
  assert.equal(rejected,variant==='original');
 }
 console.log(JSON.stringify({ok:true,name,variant}));
} finally {db.close()}
`

export const regressionPreflightCLI = `import path from "node:path"
import {runRegressionPreflight} from "./regression-preflight.ts"
import binding from "./verification-binding.json"
const result=await runRegressionPreflight(path.resolve(import.meta.dir,".."),binding.scratch)
console.log(JSON.stringify(result))
process.exitCode=result.exitCode
`
