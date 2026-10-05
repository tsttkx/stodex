import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { mkdir, readdir, realpath, symlink } from "node:fs/promises"
import type { VerificationInputScope } from "./input-scope"

// Experimental shell-invoked convenience tool, not a security sandbox. The
// existing Agent permissions and coordinator evidence gates remain authoritative.
export async function runVerificationWorkspace(
  project: string,
  scratch: string,
  args: string[],
  timeoutMs = 120_000,
  verifyCopyUnchanged = false,
  allowTestDatabases = false,
  overrides: ReadonlyArray<{ file: string; sha256: string; text: string }> = [],
  inputScope?: VerificationInputScope,
  generationSource?: string,
) {
  assert.ok(args.length && args.every((arg) => typeof arg === "string" && arg.length))
  assert.ok(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 300_000)
  assert.ok(!allowTestDatabases || verifyCopyUnchanged, "Test artifacts require input revision verification")
  assert.ok(!overrides.length || verifyCopyUnchanged, "Injected inputs require copy revision verification")
  const started = Date.now()
  const app = await realpath(project)
  const artifact = await realpath(scratch)
  assert.equal(path.basename(artifact), "scratch", "Use the task's artifact scratch directory")
  assert.ok(inside(path.dirname(app), artifact) && !inside(app, artifact), "Artifact directory must be outside app")
  const parent = path.join(artifact, "../evidence")
  await mkdir(parent, { recursive: true })
  const resolved = await realpath(parent)
  assert.ok(inside(path.dirname(app), resolved) && !inside(app, resolved), "Evidence directory escaped workspace")
  // A deep execution root plus Drizzle's own UUID scratch paths otherwise
  // reaches Windows/Bun path limits. Exclusive mkdir rejects even a collision.
  const evidence = path.join(resolved, `v-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`)
  await mkdir(evidence)
  const workdir = path.join(evidence, "app")
  await mkdir(workdir, { recursive: true })
  const before = await verificationInputs(app, "", inputScope)
  await Bun.write(path.join(evidence, "inputs.json"), JSON.stringify(before, null, 2))
  for (const entry of before) {
    const bytes = await Bun.file(path.join(app, entry.file)).arrayBuffer()
    assert.equal(hash(bytes), entry.sha256, "Source changed while copying verification inputs")
    await Bun.write(path.join(workdir, entry.file), bytes)
  }
  // Reuse installed dependencies; do not copy hundreds of MB or delete a link
  // from inside a running process. This is sharing, not enforced read-only access.
  const dependencies = await realpath(path.join(app, "node_modules"))
  await symlink(dependencies, path.join(workdir, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  assert.deepEqual(await verificationInputs(workdir), before, "Verification copy differs from original inputs")
  assert.deepEqual(await verificationInputs(app, "", inputScope), before, "Source changed before verification started")
  assert.equal(new Set(overrides.map((entry) => path.resolve(workdir, entry.file))).size, overrides.length)
  for (const entry of overrides) {
    assert.ok(!path.isAbsolute(entry.file) && inside(workdir, path.resolve(workdir, entry.file)))
    const original = before.find((input) => path.resolve(workdir, input.file) === path.resolve(workdir, entry.file))
    assert.ok(original && original.sha256 === entry.sha256, "Injected input does not match the frozen source")
    await Bun.write(path.join(workdir, entry.file), entry.text)
  }
  const copyBefore = overrides.length ? await verificationInputs(workdir) : before
  await Bun.write(path.join(evidence, "copy-inputs.json"), JSON.stringify(copyBefore, null, 2))
  const generationTransfer = generationSource ? await (async () => {
    assert.ok(verifyCopyUnchanged && overrides.length === 1 && overrides[0]!.file === "support/schema.ts", "SQL transfer is restricted to generated-schema mutations")
    const { transferSchemaGeneration } = await import("./schema-generation-reuse")
    return transferSchemaGeneration(generationSource, workdir, before, copyBefore)
  })() : undefined
  const command = [process.execPath, ...args]
  await Bun.write(
    path.join(evidence, "command.json"),
    JSON.stringify({ command, workdir, dependencies, timeoutMs }, null, 2),
  )
  const child = Bun.spawn(command, {
    cwd: workdir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(path.join(evidence, "stdout.log"), stdout)
  await Bun.write(path.join(evidence, "stderr.log"), stderr)
  const after = await verificationInputs(app, "", inputScope)
  await Bun.write(path.join(evidence, "source-after.json"), JSON.stringify(after, null, 2))
  const sourceUnchanged = JSON.stringify(before) === JSON.stringify(after)
  const copyAfter = verifyCopyUnchanged ? await verificationInputs(workdir) : undefined
  const copyUnchanged = copyAfter ? JSON.stringify(copyAfter) === JSON.stringify(copyBefore) : null
  const sourceChanges = inputChanges(before, after)
  const copyChanges = copyAfter ? inputChanges(copyBefore, copyAfter) : { changed: [], created: [] }
  const copyInputsUnchanged = copyAfter ? copyChanges.changed.length === 0 : null
  const createdFiles = copyChanges.created
  // New test data is an execution artifact, not a changed submitted input.
  // Keep it for inspection; never ignore modified inputs or new executable code.
  const allowedCreatedFiles = allowTestDatabases
    ? (
        await Promise.all(
          createdFiles.map(async (entry) => {
            if (!/^test\/(?:[^/]+\/)*[^/]+\.sqlite$/i.test(entry.file.replaceAll("\\", "/"))) return undefined
            // A matching filename/header alone must not whitelist arbitrary bytes.
            try {
              const bytes = await Bun.file(path.join(workdir, entry.file)).arrayBuffer()
              if (hash(bytes) !== entry.sha256) return undefined
              // SQLite can create a zero-byte file before its first schema write,
              // including when an intentionally broken migration fails to open.
              if (bytes.byteLength && new TextDecoder().decode(bytes.slice(0, 16)) !== "SQLite format 3\u0000")
                return undefined
              const validation = path.join(evidence, "test-databases", entry.file)
              await Bun.write(validation, bytes)
              // Even a readonly WAL connection can create sidecar files. Inspect
              // a separate evidence copy, never the input-verification tree.
              using db = new Database(validation, { readonly: true })
              const checked = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all()
              return checked.length === 1 && checked[0]!.quick_check === "ok" ? { ...entry, validation } : undefined
            } catch {
              return undefined
            }
          }),
        )
      ).filter((entry) => entry !== undefined)
    : []
  const validCopy =
    copyUnchanged !== false ||
    (allowTestDatabases && copyInputsUnchanged === true && createdFiles.length === allowedCreatedFiles.length)
  const unexpectedCreatedFiles = createdFiles.filter(
    (entry) => !allowedCreatedFiles.some((allowed) => allowed.file === entry.file),
  )
  const result = {
    project: app,
    evidence,
    workdir,
    inputScope,
    command,
    sourceUnchanged,
    copyUnchanged,
    copyInputsUnchanged,
    allowTestDatabases,
    allowedCreatedFiles,
    sourceChanges,
    copyChanges,
    unexpectedCreatedFiles,
    inputSHA256: hash(JSON.stringify(before)),
    copyInputSHA256: hash(JSON.stringify(copyBefore)),
    injectedInputs: overrides.map((entry) => ({
      file: entry.file,
      beforeSHA256: entry.sha256,
      afterSHA256: hash(entry.text),
    })),
    generationTransfer,
    commandExitCode: exitCode,
    signalCode: child.signalCode,
    timeoutMs,
    exitCode: sourceUnchanged && validCopy ? exitCode : 1,
    elapsedMs: Date.now() - started,
    status: !sourceUnchanged
      ? "source_changed"
      : !validCopy
        ? "copy_changed"
        : exitCode === 0
          ? "passed"
          : "execution_failed",
    retention: "Copy and logs retained outside scratch; no cleanup runs in the command's cwd",
  }
  await Bun.write(path.join(evidence, "result.json"), JSON.stringify(result, null, 2))
  return result
}

function inputChanges(
  before: Awaited<ReturnType<typeof verificationInputs>>,
  after: Awaited<ReturnType<typeof verificationInputs>>,
) {
  return {
    changed: before.flatMap((input) => {
      const found = after.find((entry) => entry.file === input.file)
      return found?.sha256 === input.sha256 ? [] : [{ file: input.file, kind: found ? "modified" : "deleted" }]
    }),
    created: after.filter((entry) => !before.some((input) => input.file === entry.file)),
  }
}

export async function verificationInputs(
  root: string,
  relative = "",
  inputScope?: VerificationInputScope,
): Promise<Array<{ file: string; sha256: string }>> {
  if (inputScope) {
    assert.equal(relative, "", "An explicit input scope must start at the project root")
    const { scopedVerificationInputs } = await import("./input-scope")
    return scopedVerificationInputs(root, inputScope)
  }
  const entries = await readdir(path.join(root, relative), { withFileTypes: true })
  const groups = await Promise.all(
    entries.map(async (entry) => {
      if (!relative && ["node_modules", ".git", ".checks"].includes(entry.name)) return []
      const file = path.join(relative, entry.name)
      assert.equal(entry.isSymbolicLink(), false, `Verification input must not be a link: ${file}`)
      if (entry.isDirectory()) return verificationInputs(root, file)
      assert.ok(entry.isFile(), `Unsupported verification input: ${file}`)
      return [{ file, sha256: hash(await Bun.file(path.join(root, file)).arrayBuffer()) }]
    }),
  )
  return groups.flat().sort((a, b) => a.file.localeCompare(b.file))
}

function inside(parent: string, target: string) {
  const relative = path.relative(parent, target)
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
}

function hash(value: string | ArrayBuffer) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex")
}

if (import.meta.main) {
  const scratch = process.argv[2]
  assert.ok(
    scratch && process.argv[3] === "--",
    "Usage: bun support/verify-workspace.ts <task-scratch> -- run db:generate",
  )
  const result = await runVerificationWorkspace(path.resolve(import.meta.dir, ".."), scratch, process.argv.slice(4))
  const stdout = await Bun.file(path.join(result.evidence, "stdout.log")).text()
  const stderr = await Bun.file(path.join(result.evidence, "stderr.log")).text()
  if (stdout) process.stdout.write(stdout.slice(-4_000))
  if (stderr) process.stderr.write(stderr.slice(-4_000))
  console.log(JSON.stringify(result))
  process.exitCode = result.exitCode
}
