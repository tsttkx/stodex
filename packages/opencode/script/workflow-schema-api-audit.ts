import path from "node:path"
import { inspectSchemaApi } from "./fixtures/workflow-benchmark/schema-api"
import { schemaGroups } from "./fixtures/workflow-benchmark/schema-contract"

const roots = process.argv.slice(2).map((root) => path.resolve(root))
if (!roots.length)
  throw new Error("Supply historical run roots; this read-only audit does not replace their original grades")
const root = path.resolve(`D:/stodex-tests/schema-api-audit-${Date.now()}`)
const results = []
for (const run of roots) {
  const files = await Promise.all(
    schemaGroups.map(async (group) => {
      const file = path.join(run, "workspace/app/src/schema", `${group}.ts`)
      if (!(await Bun.file(file).exists())) return { file, missing: true }
      return { file, sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex") }
    }),
  )
  if (files.some((file) => file.missing)) {
    results.push({ run, files, notExecuted: "Incomplete source modules" })
    continue
  }
  const result = await inspectSchemaApi(path.join(run, "workspace")).catch((error: unknown) => ({
    status: "not-graded",
    error: String(error),
  }))
  results.push({ run, files, result })
}
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      root,
      scope:
        "Retrospective real Drizzle API inspection. Original SQL/runtime reports remain unchanged; this is an additional requirement check, not full reacceptance or model performance.",
      checkerSHA256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(import.meta.dir, "fixtures/workflow-benchmark/schema-api.ts")).arrayBuffer())
        .digest("hex"),
      results,
    },
    null,
    2,
  ),
)
console.log(
  JSON.stringify({
    root,
    results: results.map((entry) => ({
      run: entry.run,
      status: entry.result?.status ?? "not-executed",
      findings: entry.result && "findings" in entry.result ? entry.result.findings.length : undefined,
    })),
  }),
)
