import assert from "node:assert/strict"
import type { ApiContract } from "./contract-api"

// Compile-time feedback for facts already declared in the public contract.
// This produces no application implementation, SQL semantics, or test verdict.
export function contractTypes(contracts: readonly ApiContract[]) {
  assert.ok(contracts.length, "API type contract requires tables")
  assert.equal(new Set(contracts.map((table) => table.name)).size, contracts.length, "Duplicate table contract")
  for (const table of contracts) {
    assert.match(table.group, /^[a-z][a-z_]*$/, "Invalid module name")
    assert.match(table.name, /^[a-z][a-z_]*$/, "Invalid table name")
    assert.ok(table.columns.length, "API type contract requires columns")
    assert.equal(new Set(table.columns).size, table.columns.length, "Duplicate column contract")
    for (const column of table.columns) assert.match(column, /^[a-z][a-z_]*$/, "Invalid column name")
  }
  return [...new Set(contracts.map((table) => table.group))].map((group) => ({
    file: `api-contract.${group}.ts`,
    text: [
      '// Public export/property facts only; SQL column mapping and semantics still require runtime checks.',
      ...contracts.filter((table) => table.group === group).map((table) =>
        `import type { ${table.name} } from "../src/schema/${group}.ts"`,
      ),
      'type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false',
      'type Assert<T extends true> = T',
      ...contracts.filter((table) => table.group === group).flatMap((table) => [
        `export type Contract_${table.name} = [`,
        `  Assert<Equal<typeof ${table.name}["_"]["name"], ${JSON.stringify(table.name)}>>,`,
        `  Assert<Equal<keyof typeof ${table.name}["_"]["columns"], ${table.columns.map((column) => JSON.stringify(column)).join(" | ")}>>,`,
        `]`,
      ]),
      '',
    ].join("\n"),
  }))
}
