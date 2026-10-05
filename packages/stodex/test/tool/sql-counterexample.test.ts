import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { allowSQLCounterexample, changeSQLRelation } from "../../script/fixtures/workflow-benchmark/sql-counterexample"

test.each(["refunds", '"refunds"', "`refunds`", "[refunds]", 'main."refunds"'])(
  "relaxes only the declared input in %s through actual SQLite",
  (table) => {
    const sql = `CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, amount INTEGER CHECK(amount > 0 AND amount = CAST(amount AS INTEGER)), status TEXT CHECK(status IN ('pending','done'))); CREATE TABLE other(amount INTEGER CHECK(amount > 0));`
    const result = allowSQLCounterexample(sql, "refunds", { amount: 0 })
    expect(result.checks).toBe(2)
    using original = new Database(":memory:")
    original.exec(sql)
    expect(() => original.run("INSERT INTO refunds VALUES ('r',0,'pending')")).toThrow()
    using mutant = new Database(":memory:")
    mutant.exec(result.sql)
    mutant.run("INSERT INTO refunds VALUES ('r',0,'pending')")
    expect(mutant.query("SELECT amount FROM refunds").get()).toEqual({ amount: 0 })
    expect(() => mutant.run("INSERT INTO refunds VALUES ('r2',-1,'pending')")).toThrow()
    expect(() => mutant.run("INSERT INTO refunds VALUES ('r3',1.5,'pending')")).toThrow()
    expect(() => mutant.run("INSERT INTO refunds VALUES ('r4',1,'bad')")).toThrow()
    expect(() => mutant.run("INSERT INTO other VALUES (0)")).toThrow()
  },
)

test("handles nested expressions, comments, quoted identifiers and escaped SQL literals", () => {
  const sql = `-- CREATE TABLE refund(CHECK(bogus));
    CREATE TABLE "re""funds" ("a""mount" REAL, note TEXT DEFAULT 'CHECK(a > 0) isn''t code',
      /* CHECK(fake) */ CONSTRAINT "CHECK" CHECK(("a""mount" > 0) AND (length(note) > 0)));
    CREATE TABLE other(x TEXT DEFAULT 'CREATE TABLE refund CHECK(x)');`
  const result = allowSQLCounterexample(sql, 're"funds', { 'a"mount': -1, note: "isn't valid" })
  expect(result.checks).toBe(1)
  using db = new Database(":memory:")
  db.exec(result.sql)
  db.run('INSERT INTO "re""funds" VALUES (?,?)', [-1, "isn't valid"])
  expect(() => db.run('INSERT INTO "re""funds" VALUES (?,?)', [-1, "other"])).toThrow()
})

test("NULL counterexamples use SQLite IS semantics", () => {
  const result = allowSQLCounterexample("CREATE TABLE item(n INTEGER CHECK(n IS NOT NULL))", "item", { n: null })
  using db = new Database(":memory:")
  db.exec(result.sql)
  db.run("INSERT INTO item VALUES (NULL)")
  expect(db.query("SELECT n FROM item").get()).toEqual({ n: null })
})

test("absent table/check returns no supported mutation instead of claiming coverage", () => {
  const sql = "CREATE TABLE item(n INTEGER NOT NULL)"
  expect(allowSQLCounterexample(sql, "item", { n: null })).toEqual({ checks: 0, sql })
  expect(allowSQLCounterexample(sql, "other", { n: null })).toEqual({ checks: 0, sql })
})

test.each([
  "CREATE TABLE t(n CHECK(n > 0)",
  "CREATE TABLE t(n CHECK(n > 0)); /* unfinished",
  "CREATE TABLE t(n DEFAULT 'unfinished)",
  "CREATE TABLE t(n CHECK(n > 0)))",
])("rejects malformed SQL %s", (sql) => {
  expect(() => allowSQLCounterexample(sql, "t", { n: 0 })).toThrow()
})

test("rejects empty and nonfinite declared counterexamples", () => {
  expect(() => allowSQLCounterexample("", "t", {})).toThrow()
  expect(() => allowSQLCounterexample("", "t", { n: Infinity })).toThrow()
})

test.each(['"child"', "`child`", "[child]", "child"])("targets exactly one quoted foreign relation in %s", (name) => {
  const sql = `CREATE TABLE parent(a TEXT,b TEXT,PRIMARY KEY(a,b));
    CREATE TABLE ${name}(id TEXT PRIMARY KEY,a TEXT,b TEXT,n TEXT DEFAULT 'ON DELETE CASCADE',
    /* FOREIGN KEY(a,b) REFERENCES fake(a,b) ON DELETE RESTRICT */
    CONSTRAINT "FK" FOREIGN KEY(a,b) REFERENCES parent(a,b) ON UPDATE CASCADE ON DELETE RESTRICT);
    CREATE TABLE sibling(a TEXT,b TEXT,FOREIGN KEY(a,b) REFERENCES parent(a,b) ON DELETE RESTRICT);`
  const result = changeSQLRelation(sql, { kind: "delete", table: "child", columns: ["a", "b"], target: "parent", targetColumns: ["a", "b"], onDelete: "RESTRICT" })
  expect(result.changes).toBe(1)
  using db = new Database(":memory:")
  db.exec(result.sql)
  expect(db.query("PRAGMA foreign_key_list(child)").all()).toEqual([
    expect.objectContaining({ from: "a", on_update: "CASCADE", on_delete: "CASCADE" }),
    expect.objectContaining({ from: "b", on_update: "CASCADE", on_delete: "CASCADE" }),
  ])
  expect(db.query("PRAGMA foreign_key_list(sibling)").all()[0]).toEqual(expect.objectContaining({ on_delete: "RESTRICT" }))
})

test("unique mutation matches ordered columns, retains index and skips partial/expression indexes", () => {
  const sql = `CREATE TABLE item(a TEXT,b TEXT); CREATE UNIQUE INDEX "index one" ON "item"("a",[b]); CREATE UNIQUE INDEX other ON item(b,a);`
  const result = changeSQLRelation(sql, { kind: "unique", table: "item", columns: ["a", "b"] })
  expect(result.changes).toBe(1)
  using db = new Database(":memory:")
  db.exec(result.sql)
  expect(db.query("PRAGMA index_list(item)").all()).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "index one", unique: 0 }), expect.objectContaining({ name: "other", unique: 1 }),
  ]))
  for (const index of ["CREATE UNIQUE INDEX ix ON item(a) WHERE a IS NOT NULL", "CREATE UNIQUE INDEX ix ON item(lower(a))"]) {
    expect(changeSQLRelation(index, { kind: "unique", table: "item", columns: ["a"] }).changes).toBe(0)
  }
  expect(changeSQLRelation("CREATE TABLE item(a TEXT UNIQUE)", { kind: "unique", table: "item", columns: ["a"] }).changes).toBe(0)
})

test("different FK columns/actions and ambiguous duplicate definitions cannot count as injected defects", () => {
  const sql = "CREATE TABLE child(a TEXT,FOREIGN KEY(a) REFERENCES parent(id) ON DELETE CASCADE);"
  const relation = { kind: "foreign" as const, table: "child", columns: ["a"], target: "parent", targetColumns: ["id"], onDelete: "CASCADE" }
  expect(changeSQLRelation(sql, { ...relation, onDelete: "RESTRICT" }).changes).toBe(0)
  expect(changeSQLRelation(sql, { ...relation, targetColumns: ["different"] }).changes).toBe(0)
  expect(() => changeSQLRelation(sql + sql, relation)).toThrow("Ambiguous")
})
