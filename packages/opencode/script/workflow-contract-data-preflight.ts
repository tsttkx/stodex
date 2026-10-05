import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { schemaTables } from "./fixtures/workflow-benchmark/schema-contract"
import { schemaContractData } from "./fixtures/workflow-benchmark/schema-contract-data"

const root = path.resolve(`D:/stodex-tests/contract-data-preflight-${Date.now()}`)
await mkdir(root, { recursive: true })
await Bun.write(path.join(root, "contract.ts"), schemaContractData)
const loaded = await import(pathToFileURL(path.join(root, "contract.ts")).href)
assert.deepEqual(Object.keys(loaded), ["tables"], "The mirror exports data, no implementation or verdict")
assert.deepEqual(
  loaded.tables,
  schemaTables,
  "Every table, constraint description and input example is preserved exactly",
)
await Bun.write(
  path.join(root, "types.ts"),
  `
import { tables, type ContractRow } from "./contract"
const values: (string | number | null)[] = Object.values(tables[0].row)
const invalid: ContractRow[] = tables[0].invalid
const name: string = tables[0].foreign[0].target
// @ts-expect-error SQL fixture values are not arbitrary booleans
const wrong: ContractRow = { value: true }
void [values, invalid, name, wrong]
`,
)
await Bun.write(
  path.join(root, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ESNext",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noEmit: true,
      types: [],
      skipLibCheck: true,
    },
    files: ["contract.ts", "types.ts"],
  }),
)
const compiler = Bun.spawn([process.execPath, "run", "typecheck", "--project", path.join(root, "tsconfig.json")], {
  cwd: path.resolve(import.meta.dir, ".."),
  stdout: "pipe",
  stderr: "pipe",
})
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(compiler.stdout).text(),
  new Response(compiler.stderr).text(),
  compiler.exited,
])
await Bun.write(path.join(root, "typecheck.log"), stdout + stderr)
assert.equal(exitCode, 0, "Generated data compiles with its intended consumer types")
const report = {
  root,
  passed: true,
  tables: schemaTables.length,
  declaredInvalidPatches: schemaTables.reduce((count, table) => count + table.invalid.length, 0),
  sourceSHA256: new Bun.CryptoHasher("sha256").update(schemaContractData).digest("hex"),
  typecheck: exitCode,
  scope:
    "Lossless typed mirror of existing public contract facts; no application implementation, tests or hidden oracle supplied",
}
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
