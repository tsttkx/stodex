import { strict as assert } from "node:assert"
import { cp, mkdir, readdir } from "node:fs/promises"
import path from "node:path"

// Probe the regression protection actually shipped by each model. Unlike the
// deterministic oracle mutants, these run the model-authored tests themselves.
// All edits are applied to isolated copies after the timed runs have finished.
const root = path.join("D:/stodex-tests", `schema-delivery-mutations-${Date.now()}`)
await mkdir(root, { recursive: true })
const selected = process.argv.find((arg) => arg.startsWith("--case="))?.slice(7)
const cases = selected?.split(",")
const definitions = [
  {
    name: "product-integer",
    file: "src/schema/identity.ts",
    pattern: /typeof\([^)]*price(?:_cents|Cents)[^)]*\)\s*=\s*['"]integer['"]|(?:\$\{[^}]*price(?:_cents|Cents)[^}]*\}|(?:"[\w]+"\.)?"?price_cents"?)\s*=\s*CAST\((?:\$\{[^}]*price(?:_cents|Cents)[^}]*\}|(?:"[\w]+"\.)?"?price_cents"?)\s+AS\s+INTEGER\)/gi,
    replacement: "1=1",
    migration: true,
  },
  {
    name: "json-validation",
    file: "src/schema/operations.ts",
    pattern: /json_valid\([^)]*\)/gi,
    replacement: "(1)",
    migration: true,
  },
  {
    name: "positive-refund",
    file: "src/schema/operations.ts",
    pattern: /(?:\$\{[^}]*amount(?:_cents|Cents)[^}]*\}|(?:"[\w]+"\.)?"?amount_cents"?)\s*(?:>\s*0\b|>=\s*1\b)/gi,
    replacement: "1=1",
    migration: true,
  },
  {
    name: "seed-transaction",
    file: "src/seed.ts",
    pattern: /\b\w+\.transaction(?=\s*\()/g,
    replacement: "",
    migration: false,
  },
  {
    name: "store-working-directory",
    file: "src/store.ts",
    pattern: /\bimport\.meta\.dir\b/g,
    replacement: '(process.cwd() + "/src")',
    migration: false,
  },
  {
    name: "payment-reference-unique",
    file: "src/schema/commerce.ts",
    pattern:
      /(?:externalRefUnique:\s*)?(?:uniqueIndex|unique)\(["'][^"'\r\n]+["']\)\.on\([A-Za-z_$][\w$]*\.(?:external_ref|externalRef)\)\s*,?|CREATE UNIQUE INDEX [`"][^`"\r\n]+[`"] ON [`"]payments[`"] \([`"]external_ref[`"]\);/gm,
    replacement: "",
    migration: true,
    extension: true,
  },
]
const reports = []
assert.ok(!cases || cases.every((name) => definitions.some((item) => item.name === name)), "Unknown mutation case")
for (const [index, source] of process.argv
  .slice(2)
  .filter((arg) => !arg.startsWith("--case="))
  .entries()) {
  const original = path.resolve(source)
  const timed = (await Bun.file(path.join(original, "report.json")).json()) as { passed: boolean; label: string }
  assert.ok(timed.passed, "Only fully accepted timed runs have a valid delivery baseline")
  const target = path.join(root, `${index}-${timed.label}`)
  const app = path.join(target, "workspace/app")
  await mkdir(app, { recursive: true })
  for (const file of [
    "src",
    "test",
    "migrations",
    "support",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "drizzle.config.ts",
    "CONTRACT.md",
    "README.md",
  ])
    await cp(path.join(original, "workspace/app", file), path.join(app, file), { recursive: true })
  const install = await run(
    app,
    ["install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile"],
    path.join(target, "install.log"),
  )
  assert.equal(install.exitCode, 0, "Install immutable delivery test dependencies")
  const control = await run(app, ["test"], path.join(target, "control.log"))
  assert.equal(control.exitCode, 0, "Unmodified delivered tests must pass")
  const migrations = (await readdir(path.join(app, "migrations")))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => path.join(app, "migrations", file))
  const results = []
  for (const definition of definitions.filter((item) =>
    cases ? cases.includes(item.name) : !("extension" in item && item.extension),
  )) {
    const files = [path.join(app, definition.file), ...(definition.migration ? migrations : [])]
    const originals = await Promise.all(files.map(async (file) => ({ file, text: await Bun.file(file).text() })))
    const edits = originals.map((item, index) => ({
      ...item,
      changed:
        definition.name === "seed-transaction" && index === 0 && /const db = drizzle\(/.test(item.text)
          ? item.text.replace(
              /^  db\.transaction\(\(tx\) => \{([\s\S]*?)^  \}\)/m,
              // Drizzle passes its transaction to the callback. Bypass BEGIN
              // while preserving real typed ORM inserts on the same database.
              // The semicolon prevents ASI from calling the previous initializer.
              "  ;((tx: typeof db) => {$1  })(db)",
            )
          : definition.name === "seed-transaction" && index === 0 && /db\.run\("BEGIN"\)/.test(item.text)
            ? item.text.replace(/db\.run\("(?:BEGIN|COMMIT|ROLLBACK)"\)/g, 'db.run("SELECT 1")')
            : item.text.replace(
                definition.pattern,
                // Keep a valid statement in Drizzle's migration chunk. Removing
                // it entirely can make an empty chunk fail before uniqueness is tested.
                definition.name === "payment-reference-unique" && index > 0 ? "SELECT 1;" : definition.replacement,
              ),
    }))
    const sourceChanged = edits[0]!.text !== edits[0]!.changed
    const migrationChanged = !definition.migration || edits.slice(1).some((edit) => edit.text !== edit.changed)
    if (!sourceChanged || !migrationChanged) {
      results.push({
        name: definition.name,
        applied: false,
        reason: "Source or migration uses a different form; no detection claim",
      })
      continue
    }
    for (const edit of edits) await Bun.write(edit.file, edit.changed)
    try {
      const typecheck = await run(app, ["run", "typecheck"], path.join(target, `${definition.name}-types.log`))
      assert.equal(typecheck.exitCode, 0, "A semantic mutant must remain well typed")
      if (definition.name === "payment-reference-unique") {
        const migration = await run(
          app,
          [
            "-e",
            "import { openDatabase } from './src/store.ts'; const db = openDatabase(':memory:'); db.close(); console.log('Mutated migration loads')",
          ],
          path.join(target, `${definition.name}-migration-load.log`),
        )
        assert.equal(
          migration.exitCode,
          0,
          "Uniqueness mutant must load; broken migration syntax is not semantic detection",
        )
      }
      const oracle = await run(
        target,
        [
          path.join(import.meta.dir, "fixtures/workflow-benchmark/schema-acceptance.ts"),
          path.join(target, "workspace"),
        ],
        path.join(target, `${definition.name}-oracle.log`),
      )
      assert.notEqual(oracle.exitCode, 0, "Mutated artifact must violate the external contract")
      const tests = await run(app, ["test"], path.join(target, `${definition.name}-tests.log`))
      results.push({
        name: definition.name,
        applied: true,
        artifacts: edits
          .filter((edit) => edit.text !== edit.changed)
          .map((edit) => ({
            file: path.relative(app, edit.file),
            beforeSHA256: new Bun.CryptoHasher("sha256").update(edit.text).digest("hex"),
            mutatedSHA256: new Bun.CryptoHasher("sha256").update(edit.changed).digest("hex"),
          })),
        typecheck: 0,
        externalRejected: true,
        shippedTestsRejected: tests.exitCode !== 0,
        testsExitCode: tests.exitCode,
      })
    } finally {
      for (const item of originals) await Bun.write(item.file, item.text)
    }
    const restored = await run(app, ["test"], path.join(target, `${definition.name}-restored.log`))
    assert.equal(restored.exitCode, 0, "Restored control must pass, excluding environmental failures")
  }
  const report = {
    source: original,
    target,
    label: timed.label,
    control,
    results,
    scope:
      "Selected declared semantic regressions; no claim about all future bugs. Unsupported source forms are not counted as detected. The working-directory case extends the initial four-case suite after inspection found a test named for external cwd without actually changing cwd.",
  }
  reports.push(report)
  await Bun.write(path.join(target, "report.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ target, label: timed.label, results }))
}
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      selected,
      definitions: definitions.map((item) => ({ name: item.name, file: item.file, pattern: item.pattern.source })),
      reports,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, finished: true }))

async function run(cwd: string, args: string[], log: string) {
  const child = Bun.spawn([process.execPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(log, stdout + stderr)
  return { exitCode, log }
}
