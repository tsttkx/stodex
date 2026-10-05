import assert from "node:assert/strict"
import path from "node:path"
import { cp, mkdir, symlink } from "node:fs/promises"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { runVerificationWorkspace } from "./fixtures/workflow-benchmark/verification-workspace"

const root = path.resolve(`D:/stodex-tests/workspace-preflight-${Date.now()}/空 格 O'Brien`)
const workspace = path.join(root, "workspace")
const app = path.join(workspace, "app")
const scratch = path.join(workspace, ".stodex/execution/artifacts/task/scratch")
await mkdir(scratch, { recursive: true })
await prepareSchemaBenchmark(workspace, root, false, "contract-workspace")
// Known accepted model output, copied only for testing the verification helper.
// New model trials still begin with the unimplemented application scaffold.
const control = "D:/stodex-tests/workflow-luna-contract-data-candidate-1-1790580377254/workspace/app"
for (const name of ["src", "migrations", "test", "README.md"])
  await cp(path.join(control, name), path.join(app, name), { recursive: true })
const records = []
const generated = await runVerificationWorkspace(app, scratch, ["run", "db:generate"])
assert.equal(generated.status, "passed")
assert.equal(generated.sourceUnchanged, true)
assert.ok((await Bun.file(path.join(generated.evidence, "stdout.log")).text()).includes("No schema changes"))
records.push({ name: "real-migration-generation", ...generated })

await Bun.write(path.join(app, "source-marker.txt"), "original")
for (const test of [
  {
    name: "relative-cwd-quotes-and-copy-writes",
    script: `import assert from "node:assert/strict"
import { openDatabase } from "./src/store.ts"
assert.notEqual(process.cwd(), ${JSON.stringify(app)})
assert.deepEqual(process.argv.slice(2), ["O'Brien", "中文 space", "$()", "back\\u0060tick"])
assert.equal(await Bun.file("source-marker.txt").text(), "original")
await Bun.write("source-marker.txt", "copy-only")
const db = openDatabase(":memory:")
assert.ok(db.query("SELECT name FROM sqlite_master WHERE name='users'").get())
db.close()
console.log("working copy verified")`,
    args: ["O'Brien", "中文 space", "$()", "back`tick"],
    expected: "passed",
  },
  { name: "command-failure", script: 'console.error("real failure"); process.exit(7)', expected: "execution_failed" },
  { name: "command-timeout", script: "await Bun.sleep(60000); export {}", expected: "execution_failed", timeout: 250 },
  {
    name: "original-write-detected",
    script: `await Bun.write(${JSON.stringify(path.join(app, "source-marker.txt"))}, "changed"); export {}`,
    expected: "source_changed",
  },
]) {
  await Bun.write(path.join(app, "probe.ts"), test.script)
  try {
    const result = await runVerificationWorkspace(app, scratch, ["run", "probe.ts", ...(test.args ?? [])], test.timeout)
    assert.equal(result.status, test.expected, test.name)
    if (test.name === "command-failure") assert.equal(result.commandExitCode, 7)
    if (test.name === "original-write-detected") {
      assert.equal(result.commandExitCode, 0)
      assert.equal(result.exitCode, 1)
    } else assert.equal(await Bun.file(path.join(app, "source-marker.txt")).text(), "original")
    assert.ok(await Bun.file(path.join(result.evidence, "result.json")).exists(), "Failed checks retain evidence")
    records.push({ name: test.name, ...result })
  } finally {
    await Bun.write(path.join(app, "source-marker.txt"), "original")
  }
  await Bun.write(path.join(root, "report.json"), JSON.stringify({ root, records }, null, 2))
}
await Bun.write(
  path.join(app, "probe.ts"),
  'await Bun.sleep(50); await Bun.write("parallel-marker.txt", process.cwd()); export {}',
)
const parallel = await Promise.all([
  runVerificationWorkspace(app, scratch, ["run", "probe.ts"]),
  runVerificationWorkspace(app, scratch, ["run", "probe.ts"]),
])
assert.notEqual(parallel[0]!.workdir, parallel[1]!.workdir)
assert.ok(parallel.every((item) => item.status === "passed"))
assert.equal(await Bun.file(path.join(app, "parallel-marker.txt")).exists(), false)
for (const result of parallel)
  assert.equal(await Bun.file(path.join(result.workdir, "parallel-marker.txt")).text(), result.workdir)

const cli = Bun.spawn(
  [process.execPath, path.join(app, "support/verify-workspace.ts"), scratch, "--", "run", "db:generate"],
  {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  },
)
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(cli.stdout).text(),
  new Response(cli.stderr).text(),
  cli.exited,
])
await Bun.write(path.join(root, "cli.log"), stdout + stderr)
assert.equal(exitCode, 0, "Actual CLI can be invoked from outside app")

const invalidScratch = path.join(app, "scratch")
await mkdir(invalidScratch)
await assert.rejects(runVerificationWorkspace(app, invalidScratch, ["run", "db:generate"]), /outside app/)
const external = path.join(root, "outside")
await mkdir(external)
await symlink(external, path.join(app, "external-link"), process.platform === "win32" ? "junction" : "dir")
await assert.rejects(runVerificationWorkspace(app, scratch, ["run", "db:generate"]), /must not be a link/)
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      passed: true,
      records,
      parallel,
      cli: { exitCode },
      boundary: { insideAppRejected: true, sourceLinkRejected: true },
      helperSHA256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(app, "support/verify-workspace.ts")).arrayBuffer())
        .digest("hex"),
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, cases: records.length, parallel: parallel.length, cli: exitCode }))
