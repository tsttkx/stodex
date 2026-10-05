import assert from "node:assert/strict"
import path from "node:path"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { schemaVerificationSteps } from "./fixtures/workflow-benchmark/verification-plan"

// Exercise the actual fixture preparation. This checks the experiment boundary,
// not model performance or whether an agent will follow the new entrypoint.
const root = path.resolve(`D:/stodex-tests/primary-checks-controls-${Date.now()}`)
const baseline = await prepareSchemaBenchmark(
  path.join(root, "baseline/workspace"),
  path.join(root, "baseline"),
  false,
  "contract-checks",
)
const candidate = await prepareSchemaBenchmark(
  path.join(root, "candidate/workspace"),
  path.join(root, "candidate"),
  false,
  "checks-primary",
)
assert.deepEqual(candidate.scaffold, baseline.scaffold)
assert.equal(candidate.maxConcurrency, baseline.maxConcurrency)
assert.equal(candidate.timeoutMs, baseline.timeoutMs)
assert.equal(candidate.graph.tasks.length, 1)
assert.deepEqual(candidate.graph.tasks[0]!.constraints!.verifiers, ["bun support/verify.ts"])
assert.equal(candidate.graph.tasks[0]!.review_mode, "full")
assert.ok(candidate.graph.tasks[0]!.prompt!.startsWith(baseline.graph.tasks[0]!.prompt!))
assert.ok(candidate.graph.tasks[0]!.prompt!.includes("A successful plan is not a PASS verdict"))
assert.deepEqual(
  {
    ...candidate.graph.tasks[0],
    prompt: undefined,
    constraints: { ...candidate.graph.tasks[0]!.constraints, verifiers: undefined },
  },
  {
    ...baseline.graph.tasks[0],
    prompt: undefined,
    constraints: { ...baseline.graph.tasks[0]!.constraints, verifiers: undefined },
  },
)
assert.deepEqual(
  schemaVerificationSteps.map((step) => ["bun", ...step.args].join(" ").replace(" --timeout 60000", "")).sort(),
  [...baseline.graph.tasks[0]!.constraints!.verifiers!].sort(),
)
const files = []
for (const file of baseline.scaffold.filter((file) => !file.endsWith("verification-binding.json"))) {
  const original = await Bun.file(path.join(root, "baseline/workspace", file)).arrayBuffer()
  const changed = await Bun.file(path.join(root, "candidate/workspace", file)).arrayBuffer()
  assert.deepEqual(changed, original, `No helper, requirement or configuration changes: ${file}`)
  files.push({ file, sha256: new Bun.CryptoHasher("sha256").update(original).digest("hex") })
}
await assert.rejects(
  prepareSchemaBenchmark(path.join(root, "invalid/workspace"), path.join(root, "invalid"), true, "checks-primary"),
)
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      passed: true,
      scope: "Actual fixture preparation controls, no provider calls",
      files,
      baseline: baseline.graph,
      candidate: candidate.graph,
      commands: schemaVerificationSteps,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, identicalScaffoldFiles: files.length }))
