import assert from "node:assert/strict"
import path from "node:path"

export type ApiContract = { name: string; group: string; columns: string[] }

// Public contract checks for the agent's verification entrypoint. The external
// acceptance implementation remains separate and is not copied into the task.
export async function compareContractApi(app: string, contracts: readonly ApiContract[]) {
  assert.ok(contracts.length && new Set(contracts.map((item) => item.name)).size === contracts.length)
  assert.ok(contracts.every((item) => /^[a-z_]+$/.test(item.group) && item.columns.length > 0))
  const { getTableColumns, getTableName, is, Table } = (await import(
    Bun.resolveSync("drizzle-orm", app)
  )) as typeof import("drizzle-orm")
  const observations = []
  for (const group of [...new Set(contracts.map((item) => item.group))]) {
    const exported = (await import(path.join(app, "src/schema", `${group}.ts`))) as Record<string, unknown>
    for (const contract of contracts.filter((item) => item.group === group)) {
      const table = exported[contract.name]
      const valid = is(table, Table)
      const columns = valid ? getTableColumns(table) : {}
      const actual = {
        exported: valid,
        sqlName: valid ? getTableName(table) : null,
        properties: Object.keys(columns).sort(),
        mapping: Object.entries(columns).map(([property, column]) => ({ property, sqlName: column.name })),
      }
      observations.push({
        table: contract.name,
        expected: { sqlName: contract.name, properties: [...contract.columns].sort() },
        actual,
        matched:
          actual.exported &&
          actual.sqlName === contract.name &&
          JSON.stringify(actual.properties) === JSON.stringify([...contract.columns].sort()) &&
          actual.mapping.every((column) => column.property === column.sqlName),
      })
    }
  }
  return {
    status: observations.every((item) => item.matched) ? "matched" : "mismatch",
    scope: "Public Drizzle export/property/SQL-name contract only; not database semantics or review verdict",
    observations,
  }
}

export const apiCLI = `import path from "node:path"
import { tables } from "./contract.ts"
import { compareContractApi } from "./contract-api.ts"
const report = await compareContractApi(path.resolve(import.meta.dir, ".."), tables)
console.log(JSON.stringify(report))
process.exitCode = report.status === "matched" ? 0 : 1
`
