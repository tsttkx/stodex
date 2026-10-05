import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { changeSQLRelation } from "../../script/fixtures/workflow-benchmark/sql-counterexample"
import type { SQLRelation } from "../../script/fixtures/workflow-benchmark/sql-counterexample"
import { relationScenario, verifyRelationProbe } from "../../script/fixtures/workflow-benchmark/relation-probe"

const tables: Parameters<typeof relationScenario>[0] = [
  { name: "users", primary: ["id"], unique: [["email"]], foreign: [], row: { id: "u", email: "a@test" } },
  {
    name: "orders",
    primary: ["id"],
    unique: [],
    foreign: [{ columns: ["user_id"], target: "users", targetColumns: ["id"], onDelete: "RESTRICT" }],
    row: { id: "o", user_id: "u" },
  },
  {
    name: "items",
    primary: ["id"],
    unique: [["order_id", "sku"]],
    foreign: [{ columns: ["order_id"], target: "orders", targetColumns: ["id"], onDelete: "CASCADE" }],
    row: { id: "i", order_id: "o", sku: "s" },
  },
  {
    name: "payments",
    primary: ["id"],
    unique: [["reference"]],
    foreign: [{ columns: ["order_id"], target: "orders", targetColumns: ["id"], onDelete: "RESTRICT" }],
    row: { id: "p", order_id: "o", reference: null },
  },
  {
    name: "categories",
    primary: ["id"],
    unique: [["name"]],
    foreign: [{ columns: ["parent_id"], target: "categories", targetColumns: ["id"], onDelete: "SET NULL" }],
    row: { id: "c", parent_id: null, name: "catalog" },
  },
  {
    name: "claims",
    primary: ["id"],
    unique: [],
    foreign: [
      { columns: ["order_id"], target: "orders", targetColumns: ["id"], onDelete: "RESTRICT" },
      { columns: ["user_id"], target: "users", targetColumns: ["id"], onDelete: "RESTRICT" },
    ],
    row: { id: "cl", order_id: "o", user_id: "u" },
  },
]
const sql = `CREATE TABLE users(id TEXT PRIMARY KEY NOT NULL,email TEXT NOT NULL);
CREATE UNIQUE INDEX user_email ON users(email);
CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,user_id TEXT NOT NULL,FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE RESTRICT);
CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,order_id TEXT NOT NULL,sku TEXT NOT NULL,FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE);
CREATE UNIQUE INDEX item_sku ON items(order_id,sku);
CREATE TABLE payments(id TEXT PRIMARY KEY NOT NULL,order_id TEXT NOT NULL,reference TEXT,FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE RESTRICT);
CREATE UNIQUE INDEX payment_ref ON payments(reference);
CREATE TABLE categories(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,parent_id TEXT,FOREIGN KEY(parent_id) REFERENCES categories(id) ON DELETE SET NULL);
CREATE UNIQUE INDEX category_name ON categories(name);
CREATE TABLE claims(id TEXT PRIMARY KEY NOT NULL,order_id TEXT NOT NULL,user_id TEXT NOT NULL,FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE RESTRICT,FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE RESTRICT);`

test.each(["delete", "foreign"] as const)("isolates every %s edge from unrelated descendants and ancestors", (kind) => {
  for (const table of tables)
    for (const foreign of table.foreign) {
      const relation = { kind, table: table.name, ...foreign }
      const scenario = relationScenario(
        tables,
        relation,
        table.name === "categories" ? { ...table.row, parent_id: "c" } : undefined,
      )
      const changed = changeSQLRelation(sql, relation)
      expect(changed.changes).toBe(1)
      using original = new Database(":memory:")
      original.exec(sql)
      verifyRelationProbe(original, scenario)
      expect(original.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 })
      using mutant = new Database(":memory:")
      mutant.exec(changed.sql)
      verifyRelationProbe(mutant, scenario, true)
      expect(() => verifyRelationProbe(mutant, scenario)).toThrow()
      expect(() => verifyRelationProbe(original, scenario, true)).toThrow()
    }
})

test("nullable and composite unique probes never reuse a primary key", () => {
  for (const table of tables)
    for (const columns of table.unique) {
      const relation: SQLRelation = { kind: "unique", table: table.name, columns }
      const scenario = relationScenario(
        tables,
        relation,
        table.name === "payments" ? { ...table.row, reference: "external" } : undefined,
      )
      expect(scenario.first.id).not.toEqual(scenario.second?.id)
      const changed = changeSQLRelation(sql, relation)
      expect(changed.changes).toBe(1)
      using original = new Database(":memory:")
      original.exec(sql)
      expect(verifyRelationProbe(original, scenario).outcome).toBe("rejected")
      using mutant = new Database(":memory:")
      mutant.exec(changed.sql)
      expect(verifyRelationProbe(mutant, scenario, true).outcome).toBe("accepted")
    }
})

test("an unrelated relationship cannot provide false restriction evidence", () => {
  const relation: SQLRelation = { kind: "delete", table: "claims", ...tables[5]!.foreign[1]! }
  const scenario = relationScenario(tables, relation)
  const claim = scenario.rows.find((entry) => entry.table === "claims")!
  const order = scenario.rows.find((entry) => entry.table === "orders")!
  expect(claim.row.user_id).not.toBe(order.row.user_id)
  using mutant = new Database(":memory:")
  mutant.exec(changeSQLRelation(sql, relation).sql)
  expect(verifyRelationProbe(mutant, scenario, true).outcome).toBe("deleted")
})

test("unknown or unexercised relationships fail closed", () => {
  expect(() => relationScenario(tables, { kind: "unique", table: "payments", columns: ["reference"] })).toThrow(
    "explicit valid non-null",
  )
  expect(() => relationScenario(tables, { kind: "unique", table: "payments", columns: ["id"] })).toThrow()
  const cyclic = [
    {
      name: "node",
      primary: ["id"],
      unique: [],
      foreign: [{ columns: ["parent_id"], target: "node", targetColumns: ["id"], onDelete: "RESTRICT" }],
      row: { id: "n", parent_id: "n" },
    },
  ]
  expect(() => relationScenario(cyclic, { kind: "delete", table: "node", ...cyclic[0]!.foreign[0]! })).toThrow("cyclic")
})

test("an unrelated CHECK or trigger rejecting a mutant is not detection evidence", () => {
  const relation: SQLRelation = { kind: "unique", table: "users", columns: ["email"] }
  using db = new Database(":memory:")
  db.exec(changeSQLRelation(sql, relation).sql)
  db.exec("CREATE TRIGGER forbid_email BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT,'unrelated failure'); END;")
  expect(() => verifyRelationProbe(db, relationScenario(tables, relation), true)).toThrow("unrelated failure")
})
