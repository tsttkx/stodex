import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { mkdir, symlink } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { reuseSchemaGeneration } from "../../script/fixtures/workflow-benchmark/schema-generation-reuse"

test("concurrent generation shares SQL while database contents remain independent", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "schema.sql")
  await Bun.write(file, "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>0))")
  const calls: number[] = []
  const generate = async () => {
    calls.push(Date.now())
    await Bun.sleep(30)
    return [await Bun.file(file).text()]
  }
  const [first, second] = await Promise.all([
    reuseSchemaGeneration(dir.path, "identity", generate),
    reuseSchemaGeneration(dir.path, "identity", generate),
  ])
  expect(calls).toHaveLength(1)
  expect(Object.isFrozen(first)).toBe(true)
  expect(second).toEqual(first)
  using a = new Database(":memory:")
  using b = new Database(":memory:")
  for (const sql of first) a.exec(sql)
  for (const sql of second) b.exec(sql)
  a.run("INSERT INTO item VALUES (1,2)")
  expect(b.query("SELECT * FROM item").all()).toEqual([])
  expect(() => b.run("INSERT INTO item VALUES (1,-1)")).toThrow()
  await reuseSchemaGeneration(dir.path, "stock", generate)
  expect(calls).toHaveLength(2)
  await Bun.write(file, "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>10))")
  const changed = await reuseSchemaGeneration(dir.path, "identity", generate)
  expect(calls).toHaveLength(3)
  using c = new Database(":memory:")
  for (const sql of changed) c.exec(sql)
  expect(() => c.run("INSERT INTO item VALUES (1,2)")).toThrow()
})

test("failed or concurrently changed generation cannot poison the cache", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "schema.sql")
  await Bun.write(file, "CREATE TABLE item(id INTEGER)")
  await expect(reuseSchemaGeneration(dir.path, "identity", async () => { throw new Error("generation failed") })).rejects.toThrow("generation failed")
  const sql = await reuseSchemaGeneration(dir.path, "identity", async () => [await Bun.file(file).text()])
  expect(sql).toEqual(["CREATE TABLE item(id INTEGER)"])
  await expect(reuseSchemaGeneration(dir.path, "stock", async () => {
    const statements = [await Bun.file(file).text()]
    await Bun.write(file, "CREATE TABLE changed(id INTEGER)")
    return statements
  })).rejects.toThrow("Schema input changed")
  expect(await reuseSchemaGeneration(dir.path, "stock", async () => [await Bun.file(file).text()])).toEqual(["CREATE TABLE changed(id INTEGER)"])
  await expect(reuseSchemaGeneration(dir.path, "empty", async () => [])).rejects.toThrow()
})

const moduleURL = pathToFileURL(path.resolve(import.meta.dir, "../../script/fixtures/workflow-benchmark/schema-generation-reuse.ts")).href

async function nativeGeneration(project: string, group = "identity", mode = "normal") {
  const source = `import { reuseSchemaGeneration } from ${JSON.stringify(moduleURL)}
import { Database } from "bun:sqlite"
const statements = await reuseSchemaGeneration(process.cwd(), ${JSON.stringify(group)}, async () => {
 await Bun.write(".checks/calls/" + crypto.randomUUID(), "generated")
 if (${JSON.stringify(mode)} === "fail") throw new Error("generation failed")
 const sql = await Bun.file("schema.sql").text()
 if (${JSON.stringify(mode)} === "change") await Bun.write("schema.sql", sql + " ")
 return [sql]
}, true)
const db = new Database(":memory:")
for (const sql of statements) db.exec(sql)
const rows = db.query("SELECT * FROM item").all()
db.run("INSERT INTO item VALUES (1,2)")
db.close()
console.log(JSON.stringify({ statements, rows }))`
  const child = Bun.spawn([process.execPath, "--eval", source], { cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000 })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect(child.signalCode).toBeNull()
  return { stdout, stderr, exitCode }
}

test("native processes reuse generation, never database contents, and invalidate changed inputs and groups", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>0))")
  for (const group of ["identity", "identity", "stock"]) {
    const result = await nativeGeneration(dir.path, group)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).rows).toEqual([])
  }
  expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: dir.path, dot: true }))).toHaveLength(2)
  await Bun.write(path.join(dir.path, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>1))")
  const changed = await nativeGeneration(dir.path)
  expect(changed.exitCode).toBe(0)
  expect(JSON.parse(changed.stdout).statements[0]).toContain("amount>1")
  expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: dir.path, dot: true }))).toHaveLength(3)
}, 30000)

test("cross-process SQL publication is complete under concurrent readers", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER)")
  const results = await Promise.all(Array.from({ length: 4 }, () => nativeGeneration(dir.path)))
  expect(results.every(result => result.exitCode === 0)).toBe(true)
  expect(results.map(result => JSON.parse(result.stdout).rows)).toEqual([[], [], [], []])
  expect(Array.from(new Bun.Glob(".checks/generation-cache/*.json").scanSync({ cwd: dir.path, dot: true }))).toHaveLength(1)
  expect(Array.from(new Bun.Glob(".checks/generation-cache/*.tmp").scanSync({ cwd: dir.path, dot: true }))).toHaveLength(0)
}, 30000)

test("failed generation, source drift, corrupted cache and an escaped directory fail closed", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER)")
  expect((await nativeGeneration(dir.path, "identity", "fail")).exitCode).toBe(1)
  expect((await nativeGeneration(dir.path, "identity", "change")).stderr).toContain("Schema input changed")
  expect(Array.from(new Bun.Glob(".checks/generation-cache/*.json").scanSync({ cwd: dir.path, dot: true }))).toHaveLength(0)
  expect((await nativeGeneration(dir.path)).exitCode).toBe(0)
  const file = Array.from(new Bun.Glob(".checks/generation-cache/*.json").scanSync({ cwd: dir.path, dot: true }))[0]!
  const cache = await Bun.file(path.join(dir.path, file)).json()
  await Bun.write(path.join(dir.path, file), JSON.stringify({ ...cache, statements: ["CREATE TABLE wrong(id)"] }))
  const corrupt = await nativeGeneration(dir.path)
  expect(corrupt.exitCode).toBe(1)
  expect(corrupt.stderr).toContain("Cached SQL hash mismatch")
  await Bun.write(path.join(dir.path, file), JSON.stringify({ ...cache, inputSHA256: "wrong-input-revision" }))
  const collision = await nativeGeneration(dir.path)
  expect(collision.exitCode).toBe(1)
  expect(collision.stderr).toContain("wrong-input-revision")
  await using escaped = await tmpdir()
  await using target = await tmpdir()
  await Bun.write(path.join(escaped.path, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER)")
  await mkdir(path.join(escaped.path, ".checks"))
  await symlink(target.path, path.join(escaped.path, ".checks/generation-cache"), process.platform === "win32" ? "junction" : "dir")
  const outside = await nativeGeneration(escaped.path)
  expect(outside.exitCode).toBe(1)
  expect(outside.stderr).toContain("Generation cache must stay inside")
}, 30000)

test("native generation cache works at actual deep Windows execution paths", async () => {
  await using dir = await tmpdir()
  const app = path.join(dir.path, "x".repeat(200 - dir.path.length - 1))
  await mkdir(app)
  expect(app.length).toBe(200)
  await Bun.write(path.join(app, "schema.sql"), "CREATE TABLE item(id INTEGER PRIMARY KEY, amount INTEGER CHECK(amount>0))")
  for (const result of [await nativeGeneration(app), await nativeGeneration(app)]) {
    expect(result.exitCode, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).rows).toEqual([])
  }
  expect(Array.from(new Bun.Glob(".checks/calls/*").scanSync({ cwd: app, dot: true }))).toHaveLength(1)
}, 30000)
