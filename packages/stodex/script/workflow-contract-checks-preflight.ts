import assert from "node:assert/strict"
import path from "node:path"
import { cp, mkdir } from "node:fs/promises"
import { compareContractApi } from "./fixtures/workflow-benchmark/contract-api"
import { schemaTables } from "./fixtures/workflow-benchmark/schema-contract"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { contractVerificationSteps, schemaVerificationSteps } from "./fixtures/workflow-benchmark/verification-plan"

const root = path.resolve(`D:/stodex-tests/contract-checks-controls-${Date.now()}`)
const workspace = path.join(root, "空 格 O'Brien/workspace")
const app = path.join(workspace, "app")
const source = "D:/stodex-tests/workflow-luna-schema-repair-metadata-1-1790585012272/workspace/app"
const fixture = await prepareSchemaBenchmark(workspace, root, false, "checks-contract")
assert.equal(fixture.graph.tasks.length, 1)
assert.equal(fixture.graph.tasks[0]!.review_mode, "full")
assert.deepEqual(fixture.graph.tasks[0]!.constraints!.verifiers, ["bun support/verify.ts"])
assert.deepEqual(contractVerificationSteps.slice(1), schemaVerificationSteps)
for (const name of ["src", "test", "migrations", "README.md"])
  await cp(path.join(source, name), path.join(app, name), { recursive: true })
const scratch = path.join(workspace, ".stodex/executions/exe_contract_controls/artifacts/database/scratch")
await mkdir(scratch, { recursive: true })
await Bun.write(path.join(app, "support/verification-binding.json"), JSON.stringify({ scratch }))
const controls = []
controls.push(await run("correct-complete-delivery", true))

// This defect preserves the database column name and SQL constraints. It was
// missed by an actual Reviewer and milestone advisor in the planning trial.
const file = path.join(app, "src/schema/identity.ts")
const original = await Bun.file(file).text()
assert.match(original, /password_hash\s*:/)
await Bun.write(file, original.replace(/password_hash\s*:/, "passwordHash:"))
const rejected = await run("property-only-semantic-fault", false)
assert.deepEqual(
  rejected.summary.steps.map((step: { name: string }) => step.name),
  ["api"],
)
assert.deepEqual(
  rejected.summary.notRun,
  schemaVerificationSteps.map((step) => step.name),
)
controls.push(rejected)
await Bun.write(file, original)
controls.push(await run("restored-original", true))

const actual = await compareContractApi(
  "D:/stodex-tests/workflow-plan-metadata-plan-3-1790593434190/workspace/app",
  schemaTables.filter((table) => table.group === "identity"),
)
assert.equal(actual.status, "mismatch")
assert.ok(actual.observations.some((item) => item.actual.properties.includes("passwordHash")))
assert.equal(await Bun.file(path.join(source, "src/schema/identity.ts")).text(), original)
await assert.rejects(compareContractApi(app, []))
await assert.rejects(compareContractApi(app, [{ name: "users", group: "../escape", columns: ["id"] }]))
await assert.rejects(prepareSchemaBenchmark(path.join(root, "invalid"), root, true, "checks-contract"))
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      passed: true,
      source,
      controls,
      actual,
      scope:
        "Actual public checker and six-step CLI controls, retained full review, not provider performance or proof of durable regression coverage",
    },
    null,
    2,
  ),
)
console.log(
  JSON.stringify({
    root,
    passed: true,
    cliRuns: controls.length,
    actualMismatches: actual.observations.filter((item) => !item.matched).length,
  }),
)

async function run(name: string, expected: boolean) {
  const child = Bun.spawn([process.execPath, path.join(app, "support/verify.ts")], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 300_000,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(path.join(root, name + ".log"), stdout + stderr)
  const summary = JSON.parse(stdout)
  assert.equal(summary.passed, expected, name + ": " + (summary.diagnostic ?? stderr))
  assert.equal(exitCode, expected ? 0 : 1)
  assert.ok(summary.sameInputRevision)
  if (expected) assert.equal(summary.steps.length, 6)
  return { name, exitCode, summary }
}
