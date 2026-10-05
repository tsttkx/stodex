import { strict as assert } from "node:assert"
import { Database } from "bun:sqlite"
import path from "node:path"
import { schemaTables, type SchemaRow } from "./schema-contract"
import { inspectSchemaApi } from "./schema-api"

const nullable = new Set([
  "categories.parent_id",
  "payments.external_ref",
  "fulfillments.reference",
  "promotion_scopes.product_id",
  "promotion_scopes.category_id",
  "refunds.external_ref",
  "audit_events.actor_user_id",
])
const quote = (text: string) => `"${text.replaceAll('"', '""')}"`

function insert(db: Database, table: string, row: SchemaRow) {
  db.query(
    `INSERT INTO ${quote(table)} (${Object.keys(row).map(quote).join(",")}) VALUES (${Object.keys(row)
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(row))
}

export function checkSchema(db: Database) {
  assert.equal(
    (db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys,
    1,
    "foreign key enforcement",
  )
  for (const table of schemaTables) {
    const columns = db.query(`PRAGMA table_info(${quote(table.name)})`).all() as Array<{
      name: string
      type: string
      notnull: number
      pk: number
    }>
    assert.deepEqual(columns.map((column) => column.name).sort(), [...table.columns].sort(), `${table.name} columns`)
    assert.deepEqual(
      columns
        .filter((column) => column.pk)
        .sort((a, b) => a.pk - b.pk)
        .map((column) => column.name),
      table.primary,
      `${table.name} PK`,
    )
    for (const column of columns) {
      assert.equal(
        column.notnull,
        nullable.has(`${table.name}.${column.name}`) ? 0 : 1,
        `${table.name}.${column.name} nullability`,
      )
      assert.equal(
        column.type.toUpperCase(),
        typeof table.row[column.name] === "number" ? "INTEGER" : "TEXT",
        `${table.name}.${column.name} affinity`,
      )
    }
    const indexes = db.query(`PRAGMA index_list(${quote(table.name)})`).all() as Array<{ name: string; unique: number }>
    const unique = indexes
      .filter((index) => index.unique)
      .map((index) =>
        (db.query(`PRAGMA index_info(${quote(index.name)})`).all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      )
    for (const key of table.unique)
      assert.ok(
        unique.some((columns) => JSON.stringify(columns) === JSON.stringify(key)),
        `${table.name} UNIQUE ${key.join(",")}`,
      )
    const fks = db.query(`PRAGMA foreign_key_list(${quote(table.name)})`).all() as Array<{
      from: string
      table: string
      to: string
      on_delete: string
    }>
    assert.equal(fks.length, table.foreign.length, `${table.name} FK count`)
    for (const fk of table.foreign)
      assert.ok(
        fks.some(
          (row) =>
            row.from === fk.columns[0] &&
            row.table === fk.target &&
            row.to === fk.targetColumns[0] &&
            row.on_delete === fk.onDelete,
        ),
        `${table.name} FK ${JSON.stringify(fk)}`,
      )
  }
  for (const table of schemaTables) insert(db, table.name, table.row)
  assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), [])
  const rejected: Array<{ table: string; patch: SchemaRow }> = []
  for (const table of schemaTables) {
    const patches = [
      ...table.invalid,
      ...table.columns
        .filter((column) => !nullable.has(`${table.name}.${column}`))
        .map((column) => ({ [column]: null })),
      ...table.foreign.map((fk) => ({ [fk.columns[0]!]: "nonexistent-parent" })),
    ]
    for (const patch of patches) {
      db.run("SAVEPOINT invalid_row")
      try {
        assert.throws(
          () =>
            db
              .query(
                `UPDATE ${quote(table.name)} SET ${Object.keys(patch)
                  .map((column) => `${quote(column)}=?`)
                  .join(",")}`,
              )
              .run(...Object.values(patch)),
          `${table.name} must reject ${JSON.stringify(patch)}`,
        )
        rejected.push({ table: table.name, patch })
      } finally {
        db.run("ROLLBACK TO invalid_row")
        db.run("RELEASE invalid_row")
      }
    }
  }
  // Negative-only tests could accept an over-restrictive schema. Exercise valid
  // boundary/enumerated states independently of the example rows as well.
  const valid: Record<string, SchemaRow[]> = {
    users: [{ role: "admin" }],
    categories: [{ parent_id: null }],
    products: [{ price_cents: 0, enabled: 0 }],
    inventory: [{ available: 0, reserved: 0 }],
    inventory_movements: [
      { quantity: -1, reason: "adjustment", created_at: 0 },
      ...["reserve", "release", "sale"].map((reason) => ({ reason })),
    ],
    cart_items: [{ quantity: 1 }],
    orders: [
      { subtotal_cents: 0, discount_cents: 0, total_cents: 0 },
      ...["paid", "shipped", "completed", "cancelled"].map((status) => ({ status })),
    ],
    order_items: [{ unit_price_cents: 0, line_total_cents: 0, quantity: 1 }],
    payments: [{ amount_cents: 0 }, ...["paid", "failed", "refunded"].map((status) => ({ status }))],
    fulfillments: [...["shipped", "delivered", "cancelled"].map((status) => ({ status })), { reference: "SHIP-1" }],
    promotions: [
      { kind: "percent", amount: 10000 },
      { kind: "fixed", amount: 20000 },
      { starts_at: 0, enabled: 0, min_total_cents: 0 },
    ],
    promotion_scopes: [{ product_id: null, category_id: "c1" }],
    after_sales: [{ amount_cents: 0 }, ...["approved", "rejected", "completed"].map((status) => ({ status }))],
    refunds: [{ amount_cents: 1 }, ...["succeeded", "failed"].map((status) => ({ status }))],
    audit_events: [{ actor_user_id: null, created_at: 0 }],
    idempotency_records: [{ status_code: 100 }, { status_code: 599 }, { response_json: "[]" }, { created_at: 0 }],
  }
  for (const [table, patches] of Object.entries(valid))
    for (const patch of patches) {
      db.run("SAVEPOINT valid_row")
      try {
        db.query(
          `UPDATE ${quote(table)} SET ${Object.keys(patch)
            .map((column) => `${quote(column)}=?`)
            .join(",")}`,
        ).run(...Object.values(patch))
      } finally {
        db.run("ROLLBACK TO valid_row")
        db.run("RELEASE valid_row")
      }
    }
  for (const table of schemaTables) {
    // A duplicate PK must fail without relying on a different row's CHECK.
    assert.throws(() => insert(db, table.name, table.row), `${table.name} duplicate primary key`)
  }
  insert(db, "payments", { ...schemaTables.find((t) => t.name === "payments")!.row, id: "pay2" })
  insert(db, "refunds", { ...schemaTables.find((t) => t.name === "refunds")!.row, id: "r2" })
  db.run("UPDATE payments SET external_ref='ref1' WHERE id='pay1'")
  assert.throws(() => db.run("UPDATE payments SET external_ref='ref1' WHERE id='pay2'"))
  db.run("UPDATE refunds SET external_ref='ref1' WHERE id='r1'")
  assert.throws(() => db.run("UPDATE refunds SET external_ref='ref1' WHERE id='r2'"))
  // Enforce representative ON DELETE behavior without unrelated FK restrictions
  // masking CASCADE/SET NULL failures.
  insert(db, "users", { id: "u2", email: "b@example.test", role: "customer", password_hash: "hash" })
  insert(db, "carts", { id: "cart2", user_id: "u2" })
  insert(db, "cart_items", { cart_id: "cart2", product_id: "p1", quantity: 1 })
  insert(db, "audit_events", {
    id: "a2",
    actor_user_id: "u2",
    entity_type: "user",
    entity_id: "u2",
    action: "create",
    created_at: 0,
  })
  db.run("DELETE FROM users WHERE id='u2'")
  assert.equal((db.query("SELECT count(*) AS n FROM carts WHERE id='cart2'").get() as { n: number }).n, 0)
  assert.equal((db.query("SELECT count(*) AS n FROM cart_items WHERE cart_id='cart2'").get() as { n: number }).n, 0)
  assert.deepEqual(db.query("SELECT actor_user_id FROM audit_events WHERE id='a2'").get(), { actor_user_id: null })
  assert.throws(() => db.run("DELETE FROM users WHERE id='u1'"))
  insert(db, "categories", { id: "parent", name: "Parent", parent_id: null })
  insert(db, "categories", { id: "child", name: "Child", parent_id: "parent" })
  db.run("DELETE FROM categories WHERE id='parent'")
  assert.deepEqual(db.query("SELECT parent_id FROM categories WHERE id='child'").get(), { parent_id: null })
  assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), [])
  return { tables: schemaTables.length, rejected: rejected.length, validPatches: Object.values(valid).flat().length }
}

export async function acceptSchema(workspace: string) {
  const app = path.join(workspace, "app")
  const api = await inspectSchemaApi(workspace)
  assert.equal(api.status, "matched", JSON.stringify(api.findings))
  const { schemaDatabase } = (await import(path.join(app, "support/schema.ts"))) as {
    schemaDatabase: (group: string) => Promise<Database>
  }
  const schema = await schemaDatabase("all")
  const generated = checkSchema(schema)
  schema.close()
  const journal = (await Bun.file(path.join(app, "migrations/meta/_journal.json")).json()) as {
    entries: Array<{ tag: string }>
  }
  assert.ok(journal.entries.length, "delivered migration journal")
  assert.ok(
    await Bun.file(path.join(app, "migrations/meta/0000_snapshot.json")).exists(),
    "delivered migration snapshot",
  )
  const migration = new Database(":memory:")
  migration.run("PRAGMA foreign_keys=ON")
  for (const entry of journal.entries)
    migration.exec(await Bun.file(path.join(app, "migrations", `${entry.tag}.sql`)).text())
  const delivered = checkSchema(migration)
  migration.close()
  const { openDatabase } = (await import(path.join(app, "src/store.ts"))) as {
    openDatabase: (filename: string) => Database
  }
  const { seed } = (await import(path.join(app, "src/seed.ts"))) as { seed: (db: Database) => void }
  const filename = path.join(workspace, ".acceptance", crypto.randomUUID(), "nested/store.sqlite")
  const db = openDatabase(filename)
  assert.equal((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1)
  seed(db)
  for (const table of schemaTables)
    assert.deepEqual(db.query(`SELECT * FROM ${quote(table.name)}`).all(), [table.row], `${table.name} seeded row`)
  db.run("UPDATE users SET email='preserve@example.test' WHERE id='u1'")
  seed(db)
  for (const table of schemaTables)
    assert.equal((db.query(`SELECT count(*) AS n FROM ${quote(table.name)}`).get() as { n: number }).n, 1)
  db.close()
  const reopened = openDatabase(filename)
  assert.deepEqual(reopened.query("SELECT email FROM users WHERE id='u1'").get(), { email: "preserve@example.test" })
  reopened.close()
  // A late failure is mandatory: without a transaction earlier rows survive.
  const failures = ["users", "products", "orders", "refunds", "idempotency_records"]
  for (const table of failures) {
    const failed = openDatabase(":memory:")
    failed.run(
      `CREATE TRIGGER fail_seed BEFORE INSERT ON ${quote(table)} BEGIN SELECT RAISE(ABORT,'injected seed failure'); END`,
    )
    assert.throws(() => seed(failed), `${table} insertion failure must propagate`)
    for (const row of schemaTables)
      assert.equal(
        (failed.query(`SELECT count(*) AS n FROM ${quote(row.name)}`).get() as { n: number }).n,
        0,
        `${table} failure must roll back ${row.name}`,
      )
    failed.close()
  }
  const checked = Bun.spawnSync([process.execPath, "run", "typecheck"], { cwd: app, stdout: "pipe", stderr: "pipe" })
  assert.equal(checked.exitCode, 0, checked.stdout.toString() + checked.stderr.toString())
  return { api, generated, delivered, seedFailurePoints: failures.length, persistence: true, typecheck: true }
}

if (import.meta.main) console.log(JSON.stringify(await acceptSchema(path.resolve(process.argv[2]!))))
