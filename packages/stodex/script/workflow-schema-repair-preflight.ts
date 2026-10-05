import assert from "node:assert/strict"
import path from "node:path"
import { cp } from "node:fs/promises"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"

// Validate a semantic fault before spending model calls on a repair trial.
// Neither the fault description nor the external oracle is put in the workspace.
const source = path.resolve("D:/stodex-tests/workflow-luna-contract-data-candidate-1-1790580377254")
assert.equal((await Bun.file(path.join(source, "report.json")).json()).passed, true)
const root = path.join("D:/stodex-tests", `schema-repair-preflight-${Date.now()}`)
const workspace = path.join(root, "workspace")
const app = path.join(workspace, "app")
await prepareSchemaBenchmark(workspace, root, false, "contract-workspace")
for (const file of ["src", "test", "README.md"])
  await cp(path.join(source, "workspace/app", file), path.join(app, file), { recursive: true })
const file = path.join(app, "src/schema/commerce.ts")
const original = await Bun.file(file).text()
const changed = original.replace(
  /^  externalRefUnique: uniqueIndex\("payments_external_ref_unique"\)\.on\(table.external_ref\),\r?\n/m,
  "",
)
assert.notEqual(changed, original, "Fault must change the intended unique index")
await Bun.write(file, changed)
const runs = []
for (const args of [["run", "db:generate"], ["run", "typecheck"], ["test"]]) {
  const started = Date.now()
  const child = Bun.spawn([process.execPath, ...args], { cwd: app, stdout: "pipe", stderr: "pipe", timeout: 180_000 })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const log = path.join(root, `${runs.length}-check.log`)
  await Bun.write(log, stdout + stderr)
  runs.push({ args, started, ended: Date.now(), exitCode, log })
  assert.equal(exitCode, 0, `Injected semantic fault must pass original self checks: ${log}`)
}
const oracle = path.join(source, "acceptance.ts")
const negative = Bun.spawn([process.execPath, oracle, workspace], {
  cwd: app,
  stdout: "pipe",
  stderr: "pipe",
  timeout: 180_000,
})
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(negative.stdout).text(),
  new Response(negative.stderr).text(),
  negative.exited,
])
await Bun.write(path.join(root, "external-rejection.log"), stdout + stderr)
assert.notEqual(exitCode, 0, "Independent external oracle must reject the faulty artifact")
assert.match(stdout + stderr, /payments.*unique/i, "Rejection must be for the injected defect")
const report = {
  root,
  source,
  workspace,
  passed: true,
  defect: "Missing SQL uniqueness for non-null payments.external_ref",
  provenance: "Synthetic mutation of accepted model artifact, not a new Worker result",
  sourceReportSHA256: new Bun.CryptoHasher("sha256")
    .update(await Bun.file(path.join(source, "report.json")).arrayBuffer())
    .digest("hex"),
  originalSHA256: new Bun.CryptoHasher("sha256").update(original).digest("hex"),
  changedSHA256: new Bun.CryptoHasher("sha256").update(changed).digest("hex"),
  runs,
  externalExitCode: exitCode,
}
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
