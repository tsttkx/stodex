import assert from "node:assert/strict"
import path from "node:path"
import { lstat, realpath, rename } from "node:fs/promises"
import { pathToFileURL } from "node:url"

// Called only after all benchmark model jobs have completed. Withhold the
// test-only mirror for a fresh process, then restore its exact bytes even when
// the production check fails. This is an experiment check, not a sandbox.
export async function checkSchemaWithoutContract(workspace: string, acceptanceModule: string, root: string) {
  const started = Date.now()
  const project = await realpath(workspace)
  const support = await realpath(path.join(project, "app/support"))
  const relative = path.relative(project, support)
  assert.ok(relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  const original = path.join(support, "contract.ts")
  const backup = path.join(support, `.contract-${crypto.randomUUID()}.unavailable`)
  assert.equal(path.dirname(original), support)
  assert.equal(path.dirname(backup), support)
  assert.equal(await Bun.file(backup).exists(), false)
  const present = await Bun.file(original).exists()
  const bytes = present ? await Bun.file(original).arrayBuffer() : undefined
  if (present)
    assert.equal((await lstat(original)).isSymbolicLink(), false, "Contract mirror must be a local regular file")
  const driver = path.join(root, "without-contract.ts")
  await Bun.write(
    driver,
    `
import assert from "node:assert/strict"
import { checkSchema } from ${JSON.stringify(pathToFileURL(acceptanceModule).href)}
import { schemaDatabase } from ${JSON.stringify(pathToFileURL(path.join(support, "schema.ts")).href)}
import { openDatabase } from ${JSON.stringify(pathToFileURL(path.join(project, "app/src/store.ts")).href)}
import { seed } from ${JSON.stringify(pathToFileURL(path.join(project, "app/src/seed.ts")).href)}
const generated = await schemaDatabase("all")
try { checkSchema(generated) } finally { generated.close() }
const migrated = openDatabase(":memory:")
try { checkSchema(migrated) } finally { migrated.close() }
const seeded = openDatabase(":memory:")
try {
  seed(seeded); seed(seeded)
  assert.deepEqual(seeded.query("SELECT id FROM users").all(), [{id:"u1"}])
  assert.deepEqual(seeded.query("SELECT id FROM refunds").all(), [{id:"r1"}])
} finally { seeded.close() }
console.log("Production schema, migrations and seed run without the test-only contract module")
`,
  )
  if (present) await rename(original, backup)
  try {
    const child = Bun.spawn([process.execPath, driver], {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    await Bun.write(path.join(root, "without-contract.stdout.log"), stdout)
    await Bun.write(path.join(root, "without-contract.stderr.log"), stderr)
    assert.equal(await Bun.file(original).exists(), false, "Production must not recreate verification fixtures")
    return { exitCode, withheld: present, elapsedMs: Date.now() - started, stdout, stderr }
  } finally {
    // Retain an unexpected rewrite as evidence before restoring the original.
    if (await Bun.file(original).exists())
      await rename(original, path.join(support, `.contract-${crypto.randomUUID()}.unexpected`))
    if (present) {
      await rename(backup, original)
      assert.ok(Buffer.from(await Bun.file(original).arrayBuffer()).equals(Buffer.from(bytes!)))
    }
  }
}
