import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { runVerificationProbe } from "./fixtures/workflow-benchmark/verification-probe"

// Real compiler, SQLite and child processes. The project and scripts deliberately
// live in different directories containing Unicode, spaces and apostrophes.
const root = path.resolve(`D:/stodex-tests/probe-preflight-${Date.now()}/空 格 O'Brien`)
const app = path.join(root, "workspace/app")
await mkdir(root, { recursive: true })
await prepareSchemaBenchmark(path.dirname(app), root, false, "typed-probes")
await Bun.write(path.join(app, "src/value.ts"), "export const value = 7\n")
const scratch = path.join(root, "workspace/.stodex/execution/artifacts/job/scratch")
await mkdir(scratch, { recursive: true })
const records = []
const cases = [
  {
    name: "quotes-and-relative-import",
    code: `import assert from "node:assert/strict"\nimport { Database } from "bun:sqlite"\nimport { value } from ${JSON.stringify(path.relative(scratch, path.join(app, "src/value.ts")).replaceAll("\\", "/"))}\nconst db = new Database(":memory:")\ndb.run("CREATE TABLE sample (id TEXT PRIMARY KEY, value TEXT)")\ndb.query("INSERT INTO sample VALUES (?, ?)").run("关键字", "O'Brien says \\\"hello\\\"")\nassert.deepEqual(db.query("SELECT value FROM sample WHERE id=?").get("关键字"), {value:"O'Brien says \\\"hello\\\""})\nassert.equal(value, 7)\nassert.equal(process.cwd(), ${JSON.stringify(app)})\ndb.close()\nconsole.log("probe complete")\n`,
    status: "passed",
  },
  {
    name: "bad-sqlite-bindings",
    code: 'import {Database} from "bun:sqlite"\nconst db = new Database(":memory:")\ndb.query("SELECT ?", [1]).get()\nthrow new Error("MUST_NOT_EXECUTE")\n',
    status: "check_failed",
  },
  {
    name: "bad-argument-type",
    code: 'import {Database} from "bun:sqlite"\nconst db = new Database(":memory:")\ndb.query(42)\nthrow new Error("MUST_NOT_EXECUTE")\n',
    status: "check_failed",
  },
  { name: "bad-syntax", code: 'const broken = ;\nthrow new Error("MUST_NOT_EXECUTE")', status: "check_failed" },
  {
    name: "real-assertion-failure",
    code: 'import assert from "node:assert/strict"\nassert.equal(1, 2, "actual invariant violation")\n',
    status: "execution_failed",
  },
  {
    name: "product-type-failure",
    code: 'import { broken } from "../../../../../app/src/broken.ts"\nconsole.log(broken)\n',
    status: "check_failed",
  },
  {
    name: "long-script",
    code: `const text = ${JSON.stringify("'中文 quotes'".repeat(5_000))}\nif(text.length !== 55000) throw Error(String(text.length))\n`,
    status: "passed",
  },
  { name: "execution-bound", code: "await Bun.sleep(60000)\nexport {}\n", status: "execution_failed", timeout: 250 },
]
await Bun.write(path.join(app, "src/broken.ts"), 'export const broken: number = "wrong"\n')
for (const test of cases) {
  const script = path.join(scratch, `${test.name}.ts`)
  await Bun.write(script, test.code)
  const result = await runVerificationProbe(app, script, test.timeout)
  records.push({ name: test.name, ...result })
  await Bun.write(path.join(root, "report.json"), JSON.stringify({ root, records }, null, 2))
  assert.equal(result.status, test.status, test.name)
  if (test.status === "check_failed") assert.equal(result.executed, undefined, "Ill-typed probes must not execute")
  if (test.name === "product-type-failure") {
    const diagnostics = await Bun.file(path.join(result.evidence, "typecheck.stdout.log")).text()
    assert.ok(
      diagnostics.includes("src/broken.ts"),
      "Preserve product-file diagnostic, not an automatic environment classification",
    )
  }
}
const source = path.join(scratch, "parallel.ts")
await Bun.write(source, 'console.log("independent run")\nexport {}\n')
const parallel = await Promise.all([runVerificationProbe(app, source), runVerificationProbe(app, source)])
assert.notEqual(parallel[0]!.evidence, parallel[1]!.evidence)
assert.ok(parallel.every((item) => item.status === "passed"))
assert.ok(
  parallel.every((item) => !item.evidence.startsWith(scratch + path.sep)),
  "Evidence must survive scratch cleanup",
)
const cli = Bun.spawn([process.execPath, path.join(app, "support/probe.ts"), source], {
  cwd: root,
  stdout: "pipe",
  stderr: "pipe",
})
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(cli.stdout).text(),
  new Response(cli.stderr).text(),
  cli.exited,
])
await Bun.write(path.join(root, "cli.log"), stdout + stderr)
assert.equal(exitCode, 0, "Actual CLI works from outside app with quoted/Unicode paths")
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      passed: true,
      records,
      parallel,
      cli: { exitCode },
      helperSHA256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(app, "support/probe.ts")).arrayBuffer())
        .digest("hex"),
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, cases: records.length, parallel: parallel.length, cli: exitCode }))
