import assert from "node:assert/strict"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cp, mkdir, symlink } from "node:fs/promises"
import { compareContractMetadata, metadataCLI } from "./fixtures/workflow-benchmark/contract-metadata"
import { schemaTables } from "./fixtures/workflow-benchmark/schema-contract"

const root = path.join("D:/stodex-tests", `metadata-preflight-${Date.now()}`)
const results = []
for (const sample of [
  {
    name: "accepted",
    source: "D:/stodex-tests/workflow-luna-contract-data-candidate-1-1790580377254/workspace/app",
    status: "matched",
  },
  {
    name: "missed-unique",
    source: "D:/stodex-tests/schema-repair-preflight-1790583707585/workspace/app",
    status: "mismatch",
  },
]) {
  const app = path.join(root, sample.name, "app")
  await mkdir(app, { recursive: true })
  for (const file of ["src", "support", "migrations", "package.json", "tsconfig.json", "drizzle.config.ts"])
    await cp(path.join(sample.source, file), path.join(app, file), { recursive: true })
  await symlink(
    path.join(sample.source, "node_modules"),
    path.join(app, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  )
  await Bun.write(
    path.join(app, "support/metadata.ts"),
    Bun.file(path.join(import.meta.dir, "fixtures/workflow-benchmark/contract-metadata.ts")),
  )
  await Bun.write(path.join(app, "support/check-metadata.ts"), metadataCLI)
  const started = Date.now()
  const { schemaDatabase } = await import(pathToFileURL(path.join(app, "support/schema.ts")).href)
  const database = await schemaDatabase("all")
  try {
    const result = compareContractMetadata(database, schemaTables)
    assert.equal(result.status, sample.status)
    if (sample.name === "missed-unique")
      assert.ok(
        result.findings.some(
          (item) => item.table === "payments" && item.clause === "unique" && item.status === "mismatch",
        ),
      )
    const child = Bun.spawn([process.execPath, path.join(app, "support/check-metadata.ts")], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    await Bun.write(path.join(root, `${sample.name}-cli.log`), stdout + stderr)
    assert.equal(exitCode, sample.status === "matched" ? 0 : 1, "Real CLI preserves the verification result")
    const reported = JSON.parse(stdout.trim())
    assert.equal(reported.results.length, 2)
    assert.ok(reported.results.every((item: { status: string }) => item.status === sample.status))
    results.push({
      sample,
      app,
      elapsedMs: Date.now() - started,
      cli: { exitCode, results: reported.results },
      ...result,
    })
  } finally {
    // schemaDatabase uses cached prepared statements; match its supported
    // close() lifecycle instead of Symbol.dispose's strict close(true).
    database.close()
  }
}
const report = {
  root,
  passed: true,
  scope:
    "Objective metadata comparison using public contract facts and real Drizzle-generated SQLite databases. Not a model run or complete acceptance score.",
  helperSHA256: new Bun.CryptoHasher("sha256")
    .update(
      await Bun.file(path.join(import.meta.dir, "fixtures/workflow-benchmark/contract-metadata.ts")).arrayBuffer(),
    )
    .digest("hex"),
  results,
}
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
console.log(
  JSON.stringify({
    root,
    passed: true,
    results: results.map((item) => ({
      name: item.sample.name,
      status: item.status,
      elapsedMs: item.elapsedMs,
      findings: item.findings.length,
    })),
  }),
)
