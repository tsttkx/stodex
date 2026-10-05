import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { runVerificationWorkspace } from "../../script/fixtures/workflow-benchmark/verification-workspace"
import { runVerificationPlan } from "../../script/fixtures/workflow-benchmark/verification-plan"

const createDatabase = `import { Database } from "bun:sqlite"; const db=new Database("test/generated.sqlite"); db.run("CREATE TABLE value(n INTEGER)"); db.run("INSERT INTO value VALUES (7)"); db.close();`

test("injected counterexample changes only its verified copy and retains both input revisions", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const bytes = await Bun.file(path.join(input.app, "source.ts")).text()
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    ["--eval", "import assert from 'node:assert/strict'; assert.equal(await Bun.file('source.ts').text(),'changed');"],
    10_000,
    true,
    false,
    [{ file: "source.ts", sha256, text: "changed" }],
  )
  expect(result.exitCode).toBe(0)
  expect(result.sourceUnchanged).toBe(true)
  expect(result.copyUnchanged).toBe(true)
  expect(result.copyInputSHA256).not.toBe(result.inputSHA256)
  expect(await Bun.file(path.join(input.app, "source.ts")).text()).toBe(bytes)
  expect(result.injectedInputs).toEqual([
    {
      file: "source.ts",
      beforeSHA256: sha256,
      afterSHA256: new Bun.CryptoHasher("sha256").update("changed").digest("hex"),
    },
  ])
})

test("counterexample injection rejects stale hashes and files outside its copy", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  for (const file of ["../outside.ts", "source.ts"])
    await expect(
      runVerificationWorkspace(input.app, input.scratch, ["--eval", "process.exit(0)"], 10_000, true, false, [
        { file, sha256: "wrong", text: "changed" },
      ]),
    ).rejects.toThrow()
  expect(await Bun.file(path.join(input.app, "source.ts")).text()).not.toBe("changed")
})

test("strict verification still rejects newly created files by default", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(input.app, input.scratch, ["--eval", createDatabase], 10_000, true)
  expect(result.commandExitCode).toBe(0)
  expect(result.status).toBe("copy_changed")
})

test("explicit test-data policy preserves generated SQLite evidence without masking copy changes", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    ["--eval", createDatabase],
    10_000,
    true,
    true,
  )
  expect(result.exitCode).toBe(0)
  expect(result.sourceUnchanged).toBe(true)
  expect(result.copyUnchanged).toBe(false)
  expect(result.copyInputsUnchanged).toBe(true)
  expect(result.allowedCreatedFiles.map((entry) => entry.file.replaceAll("\\", "/"))).toEqual(["test/generated.sqlite"])
  expect(await Bun.file(path.join(input.app, "test/generated.sqlite")).exists()).toBe(false)
  using db = new Database(path.join(result.workdir, "test/generated.sqlite"), { readonly: true })
  expect(db.query("SELECT n FROM value").get()).toEqual({ n: 7 })
})

test.each([
  ["modified input", 'await Bun.write("source.ts", "modified")'],
  ["deleted input", 'await Bun.file("source.ts").delete()'],
  ["new source", 'await Bun.write("new.ts", "export const hidden = true")'],
  ["fake database", 'await Bun.write("test/fake.sqlite", "not a SQLite database")'],
  ["fake SQLite header", 'await Bun.write("test/fake.sqlite", "SQLite format 3\\0not a database")'],
  ["database outside test directory", 'await Bun.write("outside.sqlite", Bun.file("test/generated.sqlite"))'],
  ["new migration", 'await Bun.write("migrations/extra.sql", "CREATE TABLE hidden(id INTEGER)")'],
])("test-data policy rejects %s", async (_name, mutation) => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    ["--eval", createDatabase + mutation],
    10_000,
    true,
    true,
  )
  expect(result.commandExitCode).toBe(0)
  expect(result.exitCode).not.toBe(0)
  expect(result.status).toBe("copy_changed")
  expect(result.sourceUnchanged).toBe(true)
})

test("closed WAL-mode test databases do not leave inspection side effects", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    ["--eval", createDatabase.replace("db.run", 'db.run("PRAGMA journal_mode=WAL"); db.run')],
    10_000,
    true,
    true,
  )
  expect(result.exitCode).toBe(0)
  expect(result.copyInputsUnchanged).toBe(true)
  expect((await readdir(path.join(result.workdir, "test"))).sort()).toEqual(["generated.sqlite", "input.test.ts"])
})

test("an opened but unwritten SQLite test database is retained as test data", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    ["--eval", 'import { Database } from "bun:sqlite"; const db = new Database("test/empty.sqlite"); db.close()'],
    10_000,
    true,
    true,
  )
  expect((await Bun.file(path.join(result.workdir, "test/empty.sqlite")).arrayBuffer()).byteLength).toBe(0)
  expect(result.status).toBe("passed")
  expect(result.allowedCreatedFiles).toHaveLength(1)
  expect(result.copyInputsUnchanged).toBe(true)
})

test("failed migration leaving an empty database preserves the real command failure", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationPlan(input.app, input.scratch, [
    {
      name: "regressions",
      timeoutMs: 10_000,
      allowTestDatabases: true,
      args: [
        "--eval",
        'import {Database} from "bun:sqlite"; const db=new Database("test/empty.sqlite"); db.close(); console.error("payment-reference: survived"); process.exit(7)',
      ],
    },
  ])
  expect(result.passed).toBe(false)
  expect(result.steps[0]!.status).toBe("execution_failed")
  expect(result.steps[0]!.exitCode).toBe(7)
  expect(result.diagnostic).toContain("payment-reference: survived")
})

test("new filesystem links cannot masquerade as test data", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  await expect(
    runVerificationWorkspace(
      input.app,
      input.scratch,
      [
        "--eval",
        'import path from "node:path"; import {symlink} from "node:fs/promises"; await symlink(path.dirname(process.cwd()), "test/linked.sqlite", "junction")',
      ],
      10_000,
      true,
      true,
    ),
  ).rejects.toThrow("Verification input must not be a link")
})

test("an existing database remains an immutable input", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const db = new Database(path.join(input.app, "test/existing.sqlite"))
  db.run("CREATE TABLE value(n INTEGER)")
  db.close()
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    [
      "--eval",
      'import {Database} from "bun:sqlite"; const db=new Database("test/existing.sqlite"); db.run("INSERT INTO value VALUES (1)"); db.close()',
    ],
    10_000,
    true,
    true,
  )
  expect(result.commandExitCode).toBe(0)
  expect(result.copyInputsUnchanged).toBe(false)
  expect(result.allowedCreatedFiles).toHaveLength(0)
  expect(result.status).toBe("copy_changed")
})

test("generated test data never authorizes changing the original project", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationWorkspace(
    input.app,
    input.scratch,
    [
      "--eval",
      createDatabase + `await Bun.write(${JSON.stringify(path.join(input.app, "source.ts"))}, "modified original")`,
    ],
    10_000,
    true,
    true,
  )
  expect(result.sourceUnchanged).toBe(false)
  expect(result.status).toBe("source_changed")
  expect(result.exitCode).not.toBe(0)
})

async function prepare(root: string) {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/task/scratch")
  await mkdir(path.join(app, "node_modules"), { recursive: true })
  await mkdir(scratch, { recursive: true })
  await Bun.write(path.join(app, "source.ts"), "export const value = 7")
  await Bun.write(path.join(app, "test/input.test.ts"), "// immutable test input")
  return { app, scratch }
}

test("combined verification names changed inputs and stops later steps", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationPlan(input.app, input.scratch, [
    {
      name: "tests",
      args: ["--eval", 'await Bun.write("source.ts", "changed"); console.log("command succeeded")'],
      timeoutMs: 10_000,
      allowTestDatabases: true,
    },
    { name: "later", args: ["--eval", "process.exit(0)"], timeoutMs: 10_000 },
  ])
  expect(result.passed).toBe(false)
  expect(result.notRun).toEqual(["later"])
  expect(JSON.parse(result.diagnostic!).copyInputChanges).toEqual([{ file: "source.ts", kind: "modified" }])
  expect(await Bun.file(path.join(input.app, "source.ts")).text()).toBe("export const value = 7")
})

test("artifact rejection does not hide an independent command failure", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const result = await runVerificationPlan(input.app, input.scratch, [
    {
      name: "regressions",
      timeoutMs: 10_000,
      allowTestDatabases: true,
      args: [
        "--eval",
        'await Bun.write("source.ts", "changed"); console.error("payment-reference: survived"); process.exit(7)',
      ],
    },
  ])
  expect(result.passed).toBe(false)
  const diagnostic = JSON.parse(result.diagnostic!)
  expect(diagnostic.commandExitCode).toBe(7)
  expect(diagnostic.commandDiagnostic).toContain("payment-reference: survived")
  expect(diagnostic.copyInputChanges).toEqual([{ file: "source.ts", kind: "modified" }])
})
