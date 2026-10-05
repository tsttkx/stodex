import assert from "node:assert/strict"

export const schemaGenerationGroups = {
  identity: ["identity"],
  stock: ["identity", "stock"],
  commerce: ["identity", "commerce"],
  operations: ["identity", "commerce", "operations"],
  all: ["identity", "stock", "commerce", "operations"],
} as const

export type SchemaDatabaseGroup = keyof typeof schemaGenerationGroups

// Public module boundaries, not inferred from whichever files currently exist.
// Dependencies provide valid parents; only the owned tables contribute cases.
export function scopeSchemaTables<
  T extends { name: string; group: string; foreign: Array<{ target: string }>; invalid: unknown[] },
>(tables: T[], group: SchemaDatabaseGroup = "all") {
  assert.ok(Object.hasOwn(schemaGenerationGroups, group), "Unknown schema group")
  assert.ok(tables.length && new Set(tables.map((table) => table.name)).size === tables.length)
  assert.ok(tables.every((table) => schemaGenerationGroups.all.some((name) => name === table.group)))
  const groups: readonly string[] = schemaGenerationGroups[group]
  if (group !== "all")
    assert.ok(
      groups.every((name) => tables.some((table) => table.group === name)),
      "Missing required schema group",
    )
  const selected = tables.filter((table) => groups.includes(table.group))
  assert.ok(
    selected.every((table) =>
      table.foreign.every((foreign) => selected.some((parent) => parent.name === foreign.target)),
    ),
    "Schema scope omits a foreign-key dependency",
  )
  const targets = selected.filter((table) => group === "all" || table.group === group)
  assert.ok(targets.length, "Empty schema target group")
  return {
    group,
    groups,
    targets,
    tables: selected.map((table) => (targets.includes(table) ? table : { ...table, invalid: [] })),
  }
}
