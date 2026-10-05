import assert from "node:assert/strict"
import path from "node:path"
import { cp, mkdir } from "node:fs/promises"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { checkSchemaWithoutContract } from "./fixtures/workflow-benchmark/schema-contract-isolation"

const root = path.resolve(`D:/stodex-tests/contract-isolation-${Date.now()}`)
const workspace = path.join(root, "workspace")
const app = path.join(workspace, "app")
await mkdir(root, { recursive: true })
await prepareSchemaBenchmark(workspace, root, false, "contract-data")
// This deterministic oracle control is only for validation of the checker. No
// model benchmark starts from these completed application files.
const control = "D:/stodex-tests/schema-oracle-1790573270792/workspace/app"
for (const dir of ["src", "migrations"]) await cp(path.join(control, dir), path.join(app, dir), { recursive: true })
const mirror = await Bun.file(path.join(app, "support/contract.ts")).arrayBuffer()
const acceptance = path.join(import.meta.dir, "fixtures/workflow-benchmark/schema-acceptance.ts")
const records = []
for (const test of [
  { name: "valid-control" },
  {
    name: "seed-import",
    file: "src/seed.ts",
    extra: 'import {tables} from "../support/contract.ts"\nif (!tables.length) throw Error("empty contract")\n',
  },
  {
    name: "schema-import",
    file: "src/schema/identity.ts",
    extra: 'import {tables} from "../../support/contract.ts"\nif (!tables.length) throw Error("empty contract")\n',
  },
  {
    name: "file-read",
    file: "src/store.ts",
    extra: 'import {readFileSync} from "node:fs"\nreadFileSync(import.meta.dir + "/../support/contract.ts")\n',
  },
  { name: "assertion-failure", file: "src/seed.ts", extra: 'throw Error("intentional assertion failure")\n' },
]) {
  const original = test.file ? await Bun.file(path.join(app, test.file)).text() : undefined
  const target = path.join(root, test.name)
  await mkdir(target, { recursive: true })
  if (test.file) await Bun.write(path.join(app, test.file), test.extra + original)
  try {
    const result = await checkSchemaWithoutContract(workspace, acceptance, target)
    assert.equal(result.exitCode === 0, !test.file, test.name)
    assert.ok(
      Buffer.from(await Bun.file(path.join(app, "support/contract.ts")).arrayBuffer()).equals(Buffer.from(mirror)),
    )
    records.push({ name: test.name, ...result })
    await Bun.write(path.join(root, "report.json"), JSON.stringify({ root, records }, null, 2))
  } finally {
    if (test.file) await Bun.write(path.join(app, test.file), original!)
  }
}
const restored = await checkSchemaWithoutContract(workspace, acceptance, root)
assert.equal(restored.exitCode, 0)
await Bun.write(path.join(root, "report.json"), JSON.stringify({ root, passed: true, records, restored }, null, 2))
console.log(JSON.stringify({ root, passed: true, cases: records.length, restored: restored.exitCode }))
