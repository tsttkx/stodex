import assert from "node:assert/strict"
import path from "node:path"
import { cp, mkdir } from "node:fs/promises"
import { runVerificationPlan } from "./fixtures/workflow-benchmark/verification-plan"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"

const root = path.resolve(`D:/stodex-tests/verification-plan-preflight-${Date.now()}/空 格 O'Brien`)
const app = path.join(root, "workspace/app")
const scratch = path.join(
  root,
  "workspace/.stodex/executions/exe_01m3kkwzn52db4tpd25p704th1/artifacts/database/scratch",
)
await mkdir(path.join(app, "node_modules"), { recursive: true })
await mkdir(scratch, { recursive: true })
await Bun.write(path.join(app, "value.txt"), "original")
await Bun.write(
  path.join(app, "success.ts"),
  `import assert from "node:assert/strict"
assert.equal(await Bun.file("value.txt").text(), "original")
assert.deepEqual(process.argv.slice(2), ["O'Brien", "中文 space", "$()", "back\\u0060tick"])
console.log("x".repeat(50000))
`,
)
await Bun.write(path.join(app, "fail.ts"), 'console.error("intentional semantic failure"); process.exit(7)')
await Bun.write(path.join(app, "copy-write.ts"), 'await Bun.write("value.txt", "changed"); export {}')
await Bun.write(
  path.join(app, "source-write.ts"),
  `await Bun.write(${JSON.stringify(path.join(app, "value.txt"))}, "changed"); export {}`,
)
await Bun.write(path.join(app, "sleep.ts"), "await Bun.sleep(60000); export {}")
const success = {
  name: "success",
  args: ["success.ts", "O'Brien", "中文 space", "$()", "back`tick"],
  timeoutMs: 10_000,
}
const records = []
const complete = await runVerificationPlan(app, scratch, [success, { ...success, name: "second" }])
assert.equal(complete.passed, true)
assert.equal(complete.steps.length, 2)
assert.ok(JSON.stringify(complete).length < 4_000, "Successful output is summarized")
const full = await Bun.file(complete.evidence).json()
assert.ok((await Bun.file(path.join(full.steps[0].evidence, "stdout.log")).text()).length >= 50_000)
records.push({ name: "real-commands-quoted-paths-full-logs-compact-summary", ...complete })

const failure = await runVerificationPlan(app, scratch, [
  { name: "failure", args: ["fail.ts"], timeoutMs: 10_000 },
  success,
])
assert.equal(failure.passed, false)
assert.equal(failure.steps[0]!.exitCode, 7)
assert.deepEqual(failure.notRun, ["success"])
assert.ok(failure.diagnostic?.includes("intentional semantic failure"))
records.push({ name: "failed-command-cannot-be-hidden-by-later-success", ...failure })

const changed = await runVerificationPlan(app, scratch, [
  { name: "copy-write", args: ["copy-write.ts"], timeoutMs: 10_000 },
])
assert.equal(changed.passed, false)
assert.equal(changed.steps[0]!.status, "copy_changed")
assert.equal(await Bun.file(path.join(app, "value.txt")).text(), "original")
records.push({ name: "read-only-check-copy-write-rejected", ...changed })

const independent = await runVerificationPlan(app, scratch, [
  { name: "generation", args: ["copy-write.ts"], timeoutMs: 10_000, generatesMigrations: true },
  success,
])
assert.equal(independent.passed, true)
assert.ok(independent.sameInputRevision)
assert.equal(await Bun.file(path.join(app, "value.txt")).text(), "original")
records.push({ name: "generation-in-one-copy-cannot-change-next-check-input", ...independent })

const tampered = await runVerificationPlan(app, scratch, [
  { name: "source-write", args: ["source-write.ts"], timeoutMs: 10_000 },
])
assert.equal(tampered.passed, false)
assert.equal(tampered.steps[0]!.status, "source_changed")
records.push({ name: "original-source-change-rejected", ...tampered })
await Bun.write(path.join(app, "value.txt"), "original")

const timeout = await runVerificationPlan(app, scratch, [{ name: "timeout", args: ["sleep.ts"], timeoutMs: 100 }])
assert.equal(timeout.passed, false)
assert.notEqual(timeout.steps[0]!.exitCode, 0)
records.push({ name: "real-process-timeout-is-not-success", ...timeout })

const concurrent = await Promise.all([
  runVerificationPlan(app, scratch, [success]),
  runVerificationPlan(app, scratch, [success]),
])
assert.ok(concurrent.every((result) => result.passed))
assert.notEqual(concurrent[0]!.evidence, concurrent[1]!.evidence)
records.push(...concurrent.map((result) => ({ name: "concurrent-calls-retain-separate-evidence", ...result })))
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify({ root, controlsPassed: true, passed: !process.argv[2], records }, null, 2),
)
console.log(JSON.stringify({ root, controlsPassed: records.length }))

if (process.argv[2]) {
  const source = path.resolve(process.argv[2])
  assert.equal((await Bun.file(path.join(source, "report.json")).json()).passed, true)
  const workspace = path.join(root, "real/workspace")
  const fixture = await prepareSchemaBenchmark(workspace, path.join(root, "real"), false, "contract-checks")
  const actual = path.join(workspace, "app")
  const bound = path.join(workspace, ".stodex/executions/exe_01m3kkwzn52db4tpd25p704th1/artifacts/database/scratch")
  await mkdir(bound, { recursive: true })
  await Bun.write(path.join(actual, "support/verification-binding.json"), JSON.stringify({ scratch: bound }))
  for (const name of ["src", "test", "migrations", "README.md"])
    await cp(path.join(source, "workspace/app", name), path.join(actual, name), { recursive: true })
  const child = Bun.spawn([process.execPath, path.join(actual, "support/verify.ts")], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(path.join(root, "real-cli.log"), stdout + stderr)
  assert.equal(exitCode, 0, "Actual installed CLI must pass a known accepted delivery from an external cwd")
  const cli = JSON.parse(stdout)
  assert.equal(cli.passed, true)
  assert.equal(cli.steps.length, 5)
  assert.ok(cli.steps.every((step: { exitCode: number }) => step.exitCode === 0))
  await Bun.write(
    path.join(root, "report.json"),
    JSON.stringify({ root, passed: true, records, source, fixture, cli }, null, 2),
  )
  console.log(JSON.stringify({ root, realCLI: true, commands: cli.steps.length }))
}
