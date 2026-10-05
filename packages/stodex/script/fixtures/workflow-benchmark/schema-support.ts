import { Database } from "bun:sqlite"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import assert from "node:assert/strict"
import { schemaGenerationGroups } from "./schema-scope"

// Installed unchanged at app/support/schema.ts in both experiment variants.
// This compiles real schema; it does not supply application tables or their tests.
export async function schemaDatabase(group: keyof typeof schemaGenerationGroups): Promise<Database> {
  if (!Object.hasOwn(schemaGenerationGroups, group)) throw new Error(`Unknown schema group: ${group}`)
  const app = path.resolve(import.meta.dir, "..")
  const options = Bun.file(path.join(import.meta.dir, "schema-generation-options.json"))
  const configuration = await options.exists() ? await options.json() : { reuse: false }
  const reuse = configuration.reuse
  const acrossProcesses = configuration.acrossProcesses ?? false
  const acrossCopies = configuration.acrossCopies ?? false
  assert.equal(typeof reuse, "boolean", "Schema generation reuse must be explicitly enabled or disabled")
  assert.equal(typeof acrossProcesses, "boolean", "Cross-process generation reuse must be explicitly enabled or disabled")
  assert.ok(!acrossProcesses || reuse, "Cross-process reuse requires generation reuse")
  assert.equal(typeof acrossCopies, "boolean", "Cross-copy generation reuse must be explicitly enabled or disabled")
  assert.ok(!acrossCopies || acrossProcesses, "Cross-copy reuse requires cross-process generation")
  const statements = reuse ? await (async () => {
    const { reuseSchemaGeneration } = await import("./schema-generation-reuse")
    return reuseSchemaGeneration(app, group, () => generateSchema(app, group), acrossProcesses)
  })() : await generateSchema(app, group)
  const db = new Database(":memory:")
  db.run("PRAGMA foreign_keys = ON")
  try {
    for (const statement of statements) db.exec(statement)
    if (db.query("PRAGMA foreign_key_check").all().length) throw new Error("Foreign key check failed")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

async function generateSchema(app: string, group: keyof typeof schemaGenerationGroups) {
  const scratch = path.join(app, ".checks", `${group}-${crypto.randomUUID()}`)
  await mkdir(scratch, { recursive: true })
  const config = path.join(scratch, "config.ts")
  const out = path.join(scratch, "migrations")
  await Bun.write(
    config,
    `export default ${JSON.stringify({
      dialect: "sqlite",
      schema: schemaGenerationGroups[group].map((name) => path.join(app, `src/schema/${name}.ts`).replaceAll("\\", "/")),
      out: out.replaceAll("\\", "/"),
    })}`,
  )
  const generated = Bun.spawn(
    [process.execPath, path.join(app, "node_modules/drizzle-kit/bin.cjs"), "generate", "--config", config],
    {
      cwd: app,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(generated.stdout).text(),
    new Response(generated.stderr).text(),
    generated.exited,
  ])
  await Bun.write(path.join(scratch, "generate.log"), stdout + stderr)
  if (exitCode !== 0) throw new Error(`Schema generation failed (${exitCode}): ${stdout}\n${stderr}`)
  const journal = (await Bun.file(path.join(out, "meta/_journal.json")).json()) as { entries: Array<{ tag: string }> }
  if (!journal.entries.length) throw new Error("No schema migrations were generated")
  return Promise.all(journal.entries.map(entry => Bun.file(path.join(out, `${entry.tag}.sql`)).text()))
}

if (import.meta.main) {
  const group = process.argv[2] ?? "all"
  if (!Object.hasOwn(schemaGenerationGroups, group)) throw new Error(`Unknown schema group: ${group}`)
  const db = await schemaDatabase(group as keyof typeof schemaGenerationGroups)
  console.log(
    JSON.stringify({
      group,
      tables: db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(),
      integrity: db.query("PRAGMA integrity_check").all(),
    }),
  )
  db.close()
}
