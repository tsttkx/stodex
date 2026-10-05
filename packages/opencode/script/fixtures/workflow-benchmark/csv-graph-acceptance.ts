import { strict as assert } from "node:assert"
import path from "node:path"

// Independent external oracle: serialize known values, then compare the entire
// returned behavior. No implementation file or model-authored test is reused.
const workspace = process.argv[2]
if (!workspace) throw new Error("Workspace argument required")
const parser = await import(path.join(workspace, "app/src/parse.ts"))
const importer = await import(path.join(workspace, "app/src/inventory.ts"))
const preview = await import(path.join(workspace, "app/src/preview.ts"))
const database = await import(path.join(workspace, "app/src/database.ts"))
const skus = [
  "plain",
  "comma,sku",
  'quote"sku',
  "line\nvalue",
  "carriage\r\nvalue",
  "库存",
  "🙂",
  " spaced ",
  "back\\slash",
]
const field = (value: string) => `"${value.replaceAll('"', '""')}"`
for (let index = 0; index < 240; index++) {
  const rows = Array.from({ length: 1 + (index % 9) }, (_, row) => ({
    sku: `${skus[(index + row) % skus.length]}-${row}`,
    available: index * (row + 1),
  }))
  const newline = index % 2 ? "\r\n" : "\n"
  const csv =
    "sku,available" +
    newline +
    rows.map((row) => `${field(row.sku)},${index % 3 ? row.available : field(String(row.available))}`).join(newline) +
    (index % 4 ? newline : "")
  assert.deepEqual(parser.parseStockCSV(csv), rows, `decode case ${index}`)
  const db = database.createDatabase()
  try {
    db.run("INSERT INTO stock VALUES ('untouched',7)")
    assert.deepEqual(importer.importStock(db, csv), { inserted: rows.length, updated: 0 })
    assert.deepEqual(importer.importStock(db, csv), { inserted: 0, updated: rows.length })
    for (const row of rows)
      assert.equal(db.query("SELECT available FROM stock WHERE sku=?").get(row.sku).available, row.available)
    assert.equal(db.query("SELECT available FROM stock WHERE sku='untouched'").get()?.available, 7)
    const initial = [{ sku: "untouched", available: 7 }]
    const result = preview.previewImport(csv, initial)
    assert.deepEqual(initial, [{ sku: "untouched", available: 7 }], "preview mutated its input")
    assert.deepEqual(result.counts, { inserted: rows.length, updated: 0 })
    assert.equal(result.rows.length, rows.length + 1)
    assert.deepEqual(result.rows, db.query("SELECT sku,available FROM stock ORDER BY sku COLLATE BINARY").all())
  } finally {
    db.close()
  }
}

const malformed = [
  '"sku",available\nx,2',
  'sku,"available"\nx,2',
  "sku,available\nx,1\nx,2",
  'sku,available\n"x,2',
  'sku,available\n"x"junk,2',
  'sku,available\nx"y,2',
  "sku,available\nx,2,3",
  "sku,available\nx",
  "sku,available\n,2",
  ...["-1", "1.5", "1e2", "0x20", "NaN", "Infinity", "9007199254740992", "", " 2", "2 ", "+2"].map(
    (n) => `sku,available\nx,${n}`,
  ),
]
for (const csv of malformed) {
  assert.throws(() => parser.parseStockCSV(csv), `invalid input accepted: ${JSON.stringify(csv)}`)
  const db = database.createDatabase()
  try {
    db.run("INSERT INTO stock VALUES ('x',17)")
    assert.throws(() => importer.importStock(db, csv))
    assert.deepEqual(db.query("SELECT * FROM stock").all(), [{ sku: "x", available: 17 }])
    assert.throws(() => preview.previewImport(csv, [{ sku: "x", available: 17 }]))
  } finally {
    db.close()
  }
}

for (const operation of ["INSERT", "UPDATE"] as const) {
  const db = database.createDatabase()
  try {
    db.run("INSERT INTO stock VALUES ('old',17),('fail',4)")
    if (operation === "INSERT") db.run("DELETE FROM stock WHERE sku='fail'")
    const before = db.query("SELECT * FROM stock ORDER BY sku").all()
    db.run(
      `CREATE TRIGGER injected BEFORE ${operation} ON stock WHEN NEW.sku='fail' BEGIN SELECT RAISE(ABORT,'test'); END`,
    )
    assert.throws(() => importer.importStock(db, "sku,available\nold,1\nfresh,2\nfail,3"))
    assert.deepEqual(db.query("SELECT * FROM stock ORDER BY sku").all(), before, `${operation} rollback`)
  } finally {
    db.close()
  }
}
console.log(
  JSON.stringify({ passed: true, validCases: 240, invalidCases: malformed.length, injectedDatabaseFailures: 2 }),
)
