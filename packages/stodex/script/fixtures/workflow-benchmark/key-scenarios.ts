import assert from "node:assert/strict"
import { relationScenario } from "./relation-probe"

// Required columns are explicit public contract facts, never guessed from a
// non-null example or from the implementation being evaluated. Referenced PKs
// cannot be removed independently without breaking SQLite FK metadata: keep
// those obligations visible for semantic review, never count them as detected.
export function keyScenarios(
  tables: Array<Parameters<typeof relationScenario>[0][number] & { columns: string[]; required: string[] }>,
  targets = tables.map(table => table.name),
) {
  assert.ok(tables.length && new Set(tables.map(table => table.name)).size === tables.length)
  assert.ok(targets.length && new Set(targets).size === targets.length && targets.every(name => tables.some(table => table.name === name)))
  for (const table of tables) {
    assert.equal(new Set(table.columns).size, table.columns.length)
    assert.equal(new Set(table.required).size, table.required.length)
    assert.ok(table.required.every(column => table.columns.includes(column)))
    assert.ok(table.primary.length && table.primary.every(column => table.required.includes(column)))
    assert.ok(table.foreign.every(foreign => tables.some(parent => parent.name === foreign.target)))
  }
  const reviewRequired = tables.filter(table => targets.includes(table.name)).flatMap(table => {
    const references = tables.flatMap(child => child.foreign.filter(foreign => foreign.target === table.name && JSON.stringify(foreign.targetColumns) === JSON.stringify(table.primary)).map(foreign => ({ table: child.name, columns: foreign.columns })))
    return references.length ? [{ kind: "primary" as const, table: table.name, columns: table.primary, references, reason: "Removing this primary key invalidates referenced foreign-key metadata; no mutation detection credit. Independent behavioral review remains required." }] : []
  })
  const scenarios = tables.filter(table => targets.includes(table.name)).flatMap(table => [
    ...(reviewRequired.some(item => item.table === table.name) ? [] : [relationScenario(tables, { kind: "primary", table: table.name, columns: table.primary })]),
    ...table.required.map(column => relationScenario(tables, { kind: "notnull", table: table.name, columns: [column] })),
  ])
  return { scenarios, reviewRequired }
}
