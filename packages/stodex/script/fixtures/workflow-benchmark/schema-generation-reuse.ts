import assert from "node:assert/strict"
import { link, lstat, mkdir, realpath, unlink } from "node:fs/promises"
import path from "node:path"
import { verificationInputs } from "./verification-workspace"

const generations = new Map<string, Promise<readonly string[]>>()

// Only generated SQL is shared. Every caller must execute it in a new database;
// no database contents, test result, mutation result or review receipt is cached.
export async function reuseSchemaGeneration(project: string, group: string, generate: () => Promise<string[]>, acrossProcesses = false) {
  const app = await realpath(project)
  const before = JSON.stringify(await verificationInputs(app))
  const digest = new Bun.CryptoHasher("sha256").update(before).digest("hex")
  const key = `${app}\0${group}\0${digest}\0${acrossProcesses}`
  const existing = generations.get(key)
  if (existing) {
    const statements = await existing
    assert.equal(JSON.stringify(await verificationInputs(app)), before, "Schema input changed during cached generation")
    return statements
  }
  // Insert before awaiting generation so concurrent callers share the same work.
  const pending = (acrossProcesses ? persistedGeneration(app, group, digest, generate) : generate()).then(async statements => {
    assert.ok(statements.length && statements.every(statement => typeof statement === "string" && statement.length))
    assert.equal(JSON.stringify(await verificationInputs(app)), before, "Schema input changed during generation")
    return Object.freeze([...statements])
  })
  generations.set(key, pending)
  return pending.catch(error => {
    if (generations.get(key) === pending) generations.delete(key)
    throw error
  })
}

// Restricted to one frozen verification workspace with fixed dependencies and
// deterministic schema modules. This is not a cache of verification results or
// an isolation/security boundary against arbitrary model-authored code.
async function persistedGeneration(app: string, group: string, inputSHA256: string, generate: () => Promise<string[]>) {
  const directory = path.join(app, ".checks", "generation-cache")
  await mkdir(directory, { recursive: true })
  assert.equal(await realpath(directory), directory, "Generation cache must stay inside its verification workspace")
  const key = generationCacheKey(app, group, inputSHA256)
  const file = path.join(directory, key + ".json")
  if (await Bun.file(file).exists()) return readGeneration(file, app, group, inputSHA256)
  const statements = await generate()
  assert.ok(statements.length && statements.every(statement => typeof statement === "string" && statement.length))
  assert.equal(new Bun.CryptoHasher("sha256").update(JSON.stringify(await verificationInputs(app))).digest("hex"), inputSHA256, "Schema input changed during persisted generation")
  const value = JSON.stringify({ version: 1, app, group, inputSHA256, statements, sqlSHA256: new Bun.CryptoHasher("sha256").update(JSON.stringify(statements)).digest("hex") })
  const temporary = path.join(directory, crypto.randomUUID().replaceAll("-", "").slice(0, 20) + ".tmp")
  await Bun.write(temporary, value)
  // Publish complete bytes without replacing another process's result. An
  // overlapping generation must agree; nondeterminism fails closed.
  const error = await link(temporary, file).then(() => undefined, (error: NodeJS.ErrnoException) => error)
  await unlink(temporary)
  if (error && error.code !== "EEXIST") throw error
  const stored = await readGeneration(file, app, group, inputSHA256)
  assert.deepEqual(stored, statements, "Concurrent schema generation produced different SQL")
  return stored
}

async function readGeneration(file: string, app: string, group: string, inputSHA256: string): Promise<readonly string[]> {
  assert.ok((await lstat(file)).isFile(), "Generation cache entry must be a regular file")
  const value = await Bun.file(file).json()
  assert.equal(value.version, 1)
  assert.equal(value.app, app)
  assert.equal(value.group, group)
  assert.equal(value.inputSHA256, inputSHA256)
  assert.ok(Array.isArray(value.statements) && value.statements.length && value.statements.every((statement: unknown) => typeof statement === "string" && statement.length))
  assert.equal(new Bun.CryptoHasher("sha256").update(JSON.stringify(value.statements)).digest("hex"), value.sqlSHA256, "Cached SQL hash mismatch")
  return Object.freeze(value.statements)
}

function generationCacheKey(app: string, group: string, inputSHA256: string) {
  // Actual execution roots are much deeper than standalone controls on Windows.
  // This is only a short filename locator: readGeneration still checks every
  // full identity field and SQL hash, rejecting any truncated-key collision.
  return new Bun.CryptoHasher("sha256").update(JSON.stringify({ app, group, inputSHA256 })).digest("hex").slice(0, 24)
}

// Copy only real generated SQL from a successful, same-input baseline into a
// new mutation workspace. The mutation still executes when SQL enters SQLite.
// Dependencies must be fixed and schema generation deterministic; no verdict,
// database contents or test process is reused.
export async function transferSchemaGeneration(
  source: string,
  target: string,
  inputs: Awaited<ReturnType<typeof verificationInputs>>,
  copied: Awaited<ReturnType<typeof verificationInputs>>,
) {
  const baseline = await Bun.file(source).json()
  assert.equal(baseline.exitCode, 0, "Generation transfer requires a passed baseline")
  assert.equal(baseline.signalCode, null)
  assert.equal(baseline.sourceUnchanged, true)
  assert.equal(baseline.copyInputsUnchanged, true)
  assert.deepEqual(baseline.injectedInputs, [], "Generation baseline must be unmodified")
  assert.equal(await realpath(path.dirname(source)), baseline.evidence)
  const app = await realpath(target)
  const original = await realpath(baseline.workdir)
  assert.equal(path.dirname(original), baseline.evidence)
  assert.notEqual(app, original)
  assert.equal(await realpath(path.join(app, "node_modules")), await realpath(path.join(original, "node_modules")), "Generation dependencies differ")
  const inputSHA256 = new Bun.CryptoHasher("sha256").update(JSON.stringify(inputs)).digest("hex")
  assert.equal(baseline.inputSHA256, inputSHA256, "Generation baseline belongs to other inputs")
  assert.equal(baseline.copyInputSHA256, inputSHA256)
  assert.deepEqual(await Bun.file(path.join(baseline.evidence, "inputs.json")).json(), inputs)
  assert.deepEqual(await Bun.file(path.join(baseline.evidence, "copy-inputs.json")).json(), inputs)
  assert.deepEqual(await verificationInputs(app), copied)
  assert.deepEqual(copied.map(entry => entry.file), inputs.map(entry => entry.file))
  assert.ok(copied.every((entry, index) => entry.sha256 === inputs[index]!.sha256 || entry.file.replaceAll("\\", "/") === "support/schema.ts"), "Only the SQL mutation adapter may differ")
  const before = await verificationInputs(original)
  assert.ok(inputs.every(entry => before.some(current => current.file === entry.file && current.sha256 === entry.sha256)), "Generation baseline inputs changed")
  const configuration = await Bun.file(path.join(app, "support/schema-generation-options.json")).json()
  assert.ok(configuration.reuse === true && configuration.acrossProcesses === true && configuration.acrossCopies === true, "Generation transfer must be explicitly enabled")
  const directory = path.join(original, ".checks/generation-cache")
  assert.equal(await realpath(directory), directory)
  const destination = path.join(app, ".checks/generation-cache")
  await mkdir(destination, { recursive: true })
  assert.equal(await realpath(destination), destination)
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(copied)).digest("hex")
  const records = []
  for (const file of new Bun.Glob("*.json").scanSync({ cwd: directory, dot: true, absolute: true })) {
    const value = await Bun.file(file).json()
    // Baseline tests can create data files; SQL generated at another input
    // revision is not reusable and is regenerated by the receiving process.
    if (value.inputSHA256 !== inputSHA256) continue
    const statements = await readGeneration(file, original, value.group, inputSHA256)
    assert.match(value.group, /^(?:all|identity|stock|commerce|operations)$/)
    const key = generationCacheKey(app, value.group, digest)
    const output = path.join(destination, key + ".json")
    assert.equal(await Bun.file(output).exists(), false, "Generation destination must be fresh")
    await Bun.write(output, JSON.stringify({ version: 1, app, group: value.group, inputSHA256: digest, statements, sqlSHA256: value.sqlSHA256 }))
    records.push({ group: value.group, source: file, sourceSHA256: new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex"), output, sqlSHA256: value.sqlSHA256 })
  }
  assert.ok(records.length, "No same-input SQL generation in baseline")
  return { baseline: source, inputSHA256, copyInputSHA256: digest, records }
}
