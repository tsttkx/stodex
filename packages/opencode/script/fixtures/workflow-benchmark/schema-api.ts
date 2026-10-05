import path from "node:path"
import { schemaGroups, schemaTables, type SchemaGroup } from "./schema-contract"

// SQL metadata cannot prove a TypeScript property/export contract. Inspect the
// real Drizzle objects separately; this does not replace database acceptance.
export async function inspectSchemaApi(workspace: string, groups: readonly SchemaGroup[] = schemaGroups) {
  const { getTableColumns, getTableName, is, Table } = (await import(
    Bun.resolveSync("drizzle-orm", path.join(workspace, "app"))
  )) as typeof import("drizzle-orm")
  const findings: Array<{ table: string; requirement: string; expected: string[]; actual: string[] }> = []
  for (const group of groups) {
    const exported = (await import(path.join(workspace, "app/src/schema", `${group}.ts`))) as Record<string, unknown>
    for (const specification of schemaTables.filter((table) => table.group === group)) {
      const table = exported[specification.name]
      if (!is(table, Table)) {
        findings.push({
          table: specification.name,
          requirement: "named Drizzle table export",
          expected: [specification.name],
          actual: Object.keys(exported),
        })
        continue
      }
      if (getTableName(table) !== specification.name)
        findings.push({
          table: specification.name,
          requirement: "exact SQL table name",
          expected: [specification.name],
          actual: [getTableName(table)],
        })
      const columns = getTableColumns(table)
      const expected = [...specification.columns].sort()
      const actual = Object.keys(columns).sort()
      if (JSON.stringify(expected) !== JSON.stringify(actual))
        findings.push({ table: specification.name, requirement: "snake_case column properties", expected, actual })
      for (const [property, column] of Object.entries(columns))
        if (property !== column.name)
          findings.push({
            table: specification.name,
            requirement: "property and SQL column name agree",
            expected: [column.name],
            actual: [property],
          })
    }
  }
  return {
    status: findings.length ? "mismatch" : "matched",
    scope: "Actual Drizzle exports and property/SQL names only; not SQL constraints or runtime acceptance",
    tables: schemaTables.filter((table) => groups.includes(table.group)).length,
    findings,
  }
}
