import assert from "node:assert/strict"
import type { Database } from "bun:sqlite"

export type MetadataContract = {
  name: string
  columns: string[]
  primary: string[]
  unique: string[][]
  foreign: Array<{ columns: string[]; target: string; targetColumns: string[]; onDelete: string }>
}

// Objective metadata only. This does not establish CHECK, transaction, seed,
// runtime, nullable-column or complete application correctness. A partial index
// may be equivalent to an unconditional constraint, but requires other evidence.
export function compareContractMetadata(db: Database, contracts: MetadataContract[]) {
  assert.ok(contracts.length, "A metadata check requires declared tables")
  assert.equal(new Set(contracts.map((table) => table.name)).size, contracts.length, "Duplicate table contract")
  const findings: Array<{
    table: string
    clause: string
    status: "mismatch" | "unresolved"
    expected: unknown
    actual: unknown
  }> = []
  const observations = contracts.map((table) => {
    assert.ok(table.name && table.columns.length, "Table and columns must be declared")
    const columns = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${quote(table.name)})`).all()
    const primary = columns
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name)
    const indexes = db
      .query<{ name: string; unique: number; partial: number }, []>(`PRAGMA index_list(${quote(table.name)})`)
      .all()
      .filter((index) => index.unique === 1)
      .map((index) => ({
        name: index.name,
        partial: index.partial === 1,
        columns: db
          .query<{ name: string | null }, []>(`PRAGMA index_info(${quote(index.name)})`)
          .all()
          .map((column) => column.name),
      }))
    const foreignRows = db
      .query<
        { id: number; seq: number; table: string; from: string; to: string; on_delete: string },
        []
      >(`PRAGMA foreign_key_list(${quote(table.name)})`)
      .all()
    const foreign = [...new Set(foreignRows.map((row) => row.id))].map((id) => {
      const rows = foreignRows.filter((row) => row.id === id).sort((a, b) => a.seq - b.seq)
      return {
        columns: rows.map((row) => row.from),
        target: rows[0]!.table,
        targetColumns: rows.map((row) => row.to),
        onDelete: rows[0]!.on_delete.toLowerCase(),
      }
    })
    if (!same([...table.columns].sort(), columns.map((column) => column.name).sort()))
      findings.push({
        table: table.name,
        clause: "columns",
        status: "mismatch",
        expected: table.columns,
        actual: columns.map((column) => column.name),
      })
    if (!same(table.primary, primary))
      findings.push({
        table: table.name,
        clause: "primary",
        status: "mismatch",
        expected: table.primary,
        actual: primary,
      })
    for (const key of table.unique) {
      assert.ok(
        key.length && key.every((column) => table.columns.includes(column)),
        "Unique contract references unknown columns",
      )
      const matching = indexes.filter((index) => same([...key].sort(), [...index.columns].sort()))
      // INTEGER PRIMARY KEY may have no index_list row. It still enforces a
      // declared unique key when the key is exactly the primary key.
      if (same([...key].sort(), [...primary].sort()) || matching.some((index) => !index.partial)) continue
      findings.push({
        table: table.name,
        clause: "unique",
        status: matching.length ? "unresolved" : "mismatch",
        expected: key,
        actual: indexes,
      })
    }
    for (const key of table.foreign)
      if (
        !foreign.some(
          (actual) =>
            same(actual.columns, key.columns) &&
            actual.target === key.target &&
            same(actual.targetColumns, key.targetColumns) &&
            actual.onDelete === key.onDelete.toLowerCase(),
        )
      )
        findings.push({ table: table.name, clause: "foreign", status: "mismatch", expected: key, actual: foreign })
    return { table: table.name, columns: columns.map((column) => column.name), primary, indexes, foreign }
  })
  return {
    covered: [
      "declared column names",
      "ordered primary key",
      "required unique keys",
      "required foreign keys and delete actions",
    ],
    findings,
    observations,
    status: findings.some((item) => item.status === "mismatch")
      ? "mismatch"
      : findings.length
        ? "unresolved"
        : "matched",
  }
}

function quote(value: string) {
  return `"${value.replaceAll('"', '""')}"`
}

function same(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

// Installed only for the whole-delivery experiment, where all modules and the
// store are declared outputs. It checks source-generated and shipped databases.
export const metadataCLI = `import { compareContractMetadata } from "./metadata.ts"
import { schemaDatabase } from "./schema.ts"
import { tables } from "./contract.ts"
import { openDatabase } from "../src/store.ts"
const started = Date.now()
const schema = await schemaDatabase("all")
const results = []
try { results.push({ source: "generated-schema", ...compareContractMetadata(schema, tables) }) }
finally { schema.close() }
const delivered = openDatabase(":memory:")
try { results.push({ source: "delivered-migrations", ...compareContractMetadata(delivered, tables) }) }
finally { delivered.close() }
console.log(JSON.stringify({ scope: "Contract metadata only; not complete acceptance or a review verdict", elapsedMs: Date.now() - started, results }))
process.exitCode = results.some(result => result.status === "mismatch") ? 1 : results.some(result => result.status === "unresolved") ? 2 : 0
`
