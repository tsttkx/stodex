import assert from "node:assert/strict"
import type { Database } from "bun:sqlite"
import type { SQLRelation } from "./sql-counterexample"

type Row = Record<string, string | number | null>
type Table = {
  name: string
  primary: string[]
  unique: string[][]
  required?: string[]
  foreign: Array<{ columns: string[]; target: string; targetColumns: string[]; onDelete: string }>
  row: Row
}

// Each FK edge gets a separate ancestor tree. A sibling relation can therefore
// neither block the target deletion nor make a missing restriction look tested.
// Alternate valid rows (e.g. XOR targets and nullable unique keys) are explicit
// caller input, never guessed from application code or generated assertions.
export function relationScenario(tables: Table[], relation: SQLRelation, row?: Row) {
  const definitions = new Map(tables.map((table) => [table.name, table]))
  assert.equal(definitions.size, tables.length)
  const definition = definitions.get(relation.table)
  assert.ok(definition)
  if (relation.kind === "unique")
    assert.ok(definition.unique.some((columns) => JSON.stringify(columns) === JSON.stringify(relation.columns)))
  if (relation.kind === "primary") assert.deepEqual(relation.columns, definition.primary)
  if (relation.kind === "notnull") {
    assert.equal(relation.columns.length, 1)
    assert.ok(definition.required?.includes(relation.columns[0]!), "NULL probes require an explicit required-column contract")
  }
  if (relation.kind === "foreign" || relation.kind === "delete")
    assert.ok(
      definition.foreign.some(
        (foreign) =>
          JSON.stringify(foreign.columns) === JSON.stringify(relation.columns) &&
          foreign.target === relation.target &&
          JSON.stringify(foreign.targetColumns) === JSON.stringify(relation.targetColumns) &&
          foreign.onDelete === relation.onDelete,
      ),
    )
  const rows: Array<{ table: string; row: Row }> = []
  const state = { next: 0 }
  const build = (table: Table, value: Row, ancestry: string[]): { row: Row; parents: Map<string, Row> } => {
    const identity = JSON.stringify([
      table.name,
      table.foreign.flatMap((foreign) => foreign.columns.map((column) => value[column])),
    ])
    assert.ok(!ancestry.includes(identity), "A cyclic non-null ancestor needs an explicit supported fixture")
    const instance = ++state.next
    const copy = { ...value }
    const foreignColumns = new Set(table.foreign.flatMap((foreign) => foreign.columns))
    for (const column of new Set([...table.primary, ...table.unique.flat()])) {
      if (foreignColumns.has(column) || copy[column] === null) continue
      assert.equal(typeof copy[column], "string", "Relation probes require text identity/unique inputs")
      copy[column] = `${copy[column]}-probe-${instance}`
    }
    const parents = new Map<string, Row>()
    for (const foreign of table.foreign) {
      if (foreign.columns.some((column) => copy[column] === null)) continue
      const parent = definitions.get(foreign.target)
      assert.ok(parent && foreign.columns.length === foreign.targetColumns.length)
      const result = build(parent, parent.row, [...ancestry, identity])
      foreign.columns.forEach((column, index) => {
        assert.ok(foreign.targetColumns[index]! in result.row)
        copy[column] = result.row[foreign.targetColumns[index]!]!
      })
      parents.set(JSON.stringify(foreign.columns), result.row)
    }
    rows.push({ table: table.name, row: copy })
    return { row: copy, parents }
  }
  // A self-FK whose canonical row is NULL is finite: the referenced ancestor
  // stays at its canonical NULL while the explicit root row selects a parent.
  const root = { ...(row ?? definition.row) }
  assert.ok(
    relation.columns.every((column) => root[column] !== null && root[column] !== undefined),
    "Provide an explicit valid non-null relation row",
  )
  const first = build(definition, root, [])
  const second = relation.kind === "unique" || relation.kind === "primary" ? build(definition, root, []) : undefined
  const parent = relation.kind === "foreign" || relation.kind === "delete" ? first.parents.get(JSON.stringify(relation.columns)) : undefined
  if (relation.kind === "foreign" || relation.kind === "delete") assert.ok(parent)
  return { relation, rows, first: first.row, second: second?.row, parent, primary: definition.primary }
}

export function verifyRelationProbe(db: Database, scenario: ReturnType<typeof relationScenario>, mutant = false) {
  const relation = scenario.relation
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`
  const locate = (columns: string[]) => columns.map((column) => `${quote(column)} IS ?`).join(" AND ")
  db.exec("PRAGMA foreign_keys=ON")
  assert.deepEqual(db.query("PRAGMA foreign_keys").get(), { foreign_keys: 1 })
  db.exec("SAVEPOINT relation_probe")
  try {
    const setup = []
    for (const entry of scenario.rows) {
      const columns = Object.keys(entry.row)
      const statement = { sql: `INSERT INTO ${quote(entry.table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`, parameters: Object.values(entry.row) }
      db.run(statement.sql, statement.parameters)
      setup.push(statement)
    }
    assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0)
    const before = scenario.second ?? scenario.first
    const values = scenario.primary.map((column) => before[column]!)
    assert.equal(
      db.query(`SELECT * FROM ${quote(relation.table)} WHERE ${locate(scenario.primary)}`).all(...values).length,
      1,
    )
    // PK/NULL probes may change the lookup key itself. SQLite's hidden rowid
    // identifies exactly the updated row even after two logical keys collide.
    // WITHOUT ROWID or an explicitly shadowed rowid is unsupported, not a hit.
    const keyChanging = relation.kind === "primary" || relation.kind === "notnull"
    if (keyChanging) assert.ok(!Object.keys(before).some(column => column.toLowerCase() === "_rowid_"))
    const rowid = keyChanging ? db.query<{ identity: number }, (string | number | null)[]>(`SELECT _rowid_ AS identity FROM ${quote(relation.table)} WHERE ${locate(scenario.primary)}`).get(...values)?.identity : undefined
    if (keyChanging) assert.ok(typeof rowid === "number" && Number.isSafeInteger(rowid))
    const predicate = keyChanging ? "_rowid_ IS ?" : locate(scenario.primary)
    const identity = keyChanging ? [rowid!] : values
    const statement = relation.kind === "delete"
      ? { sql: `DELETE FROM ${quote(relation.target)} WHERE ${locate(relation.targetColumns)}`, parameters: relation.targetColumns.map((column) => scenario.parent![column]!) }
      : { sql: `UPDATE ${quote(relation.table)} SET ${relation.columns.map((column) => `${quote(column)}=?`).join(",")} WHERE ${predicate}`, parameters: [...relation.columns.map((column,index) => relation.kind === "notnull" ? null : relation.kind === "unique" || relation.kind === "primary" ? scenario.first[column]! : `absent-parent-${index}`), ...identity] }
    const operation = () => db.run(statement.sql, statement.parameters)
    const trace = { setup, operation: statement, observe: { sql: `SELECT * FROM ${quote(relation.table)} WHERE ${predicate}`, parameters: identity } }
    const action =
      relation.kind === "delete"
        ? mutant
          ? ["RESTRICT", "NO ACTION"].includes(relation.onDelete)
            ? "CASCADE"
            : "RESTRICT"
          : relation.onDelete
        : undefined
    if (action) assert.ok(["RESTRICT", "NO ACTION", "CASCADE", "SET NULL"].includes(action))
    const rejected = action ? ["RESTRICT", "NO ACTION"].includes(action) : !mutant
    if (rejected) {
      const message = relation.kind === "unique" || relation.kind === "primary" ? `UNIQUE constraint failed: ${relation.columns.map(column => `${relation.table}.${column}`).join(", ")}` : relation.kind === "notnull" ? `NOT NULL constraint failed: ${relation.table}.${relation.columns[0]}` : "FOREIGN KEY constraint failed"
      assert.throws(operation, (error: unknown) => error instanceof Error && error.message.includes(message))
      assert.deepEqual(
        db.query(trace.observe.sql).get(...identity),
        before,
      )
      return { outcome: "rejected", relation, key: JSON.stringify(relation), trace: { ...trace, after: db.query(trace.observe.sql).get(...identity) } }
    }
    operation()
    // Bun's run().changes includes cascading effects; SQLite changes() counts
    // only the direct statement, whose predicate must select one target row.
    assert.deepEqual(db.query("SELECT changes() AS n").get(), { n: 1 })
    const after = db
      .query<
        Row,
        (string | number | null)[]
      >(trace.observe.sql)
      .get(...identity)
    if (action === "CASCADE") assert.equal(after, null, "Cascade must remove the dependent row")
    if (action === "SET NULL") {
      assert.ok(after)
      assert.deepEqual(after, { ...before, ...Object.fromEntries(relation.columns.map((column) => [column, null])) })
    }
    if (!action) {
      const expected = {
        ...before,
        ...Object.fromEntries(
          relation.columns.map((column, index) => [
            column,
            relation.kind === "notnull" ? null : relation.kind === "unique" || relation.kind === "primary" ? scenario.first[column]! : `absent-parent-${index}`,
          ]),
        ),
      }
      assert.deepEqual(
        db
          .query(trace.observe.sql)
          .get(...(keyChanging ? identity : scenario.primary.map(column => expected[column]!))),
        expected,
      )
    }
    return { outcome: action === "CASCADE" ? "deleted" : action === "SET NULL" ? "nullified" : "accepted", relation, key: JSON.stringify(relation), trace: { ...trace, after } }
  } finally {
    db.exec("ROLLBACK TO relation_probe; RELEASE relation_probe")
  }
}
