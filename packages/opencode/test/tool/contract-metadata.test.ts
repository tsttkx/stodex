import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { compareContractMetadata } from "../../script/fixtures/workflow-benchmark/contract-metadata"

const contract = [
  { name: "payments", columns: ["id", "external_ref"], primary: ["id"], unique: [["external_ref"]], foreign: [] },
]

test("checks nullable unique metadata even when all existing example values are NULL", () => {
  using db = new Database(":memory:")
  db.exec(
    "CREATE TABLE payments(id INTEGER PRIMARY KEY, external_ref TEXT UNIQUE); INSERT INTO payments VALUES (1,NULL),(2,NULL)",
  )
  expect(compareContractMetadata(db, contract).status).toBe("matched")
  db.exec("INSERT INTO payments VALUES (3,'reference')")
  expect(() => db.exec("INSERT INTO payments VALUES (4,'reference')")).toThrow()
})

test("missing nullable uniqueness is a concrete mismatch despite valid example rows", () => {
  using db = new Database(":memory:")
  db.exec(
    "CREATE TABLE payments(id INTEGER PRIMARY KEY, external_ref TEXT); INSERT INTO payments VALUES (1,NULL),(2,NULL),(3,'same'),(4,'same')",
  )
  const result = compareContractMetadata(db, contract)
  expect(result.status).toBe("mismatch")
  expect(result.findings).toEqual([
    { table: "payments", clause: "unique", status: "mismatch", expected: ["external_ref"], actual: [] },
  ])
})

test("partial unique indexes require behavioral proof, including semantically equivalent predicates", () => {
  using db = new Database(":memory:")
  db.exec(
    "CREATE TABLE payments(id INTEGER PRIMARY KEY, external_ref TEXT); CREATE UNIQUE INDEX partial_reference ON payments(external_ref) WHERE external_ref='protected'",
  )
  expect(compareContractMetadata(db, contract).status).toBe("unresolved")
  db.exec(
    "INSERT INTO payments VALUES (1,'unprotected'),(2,'unprotected'); DELETE FROM payments; DROP INDEX partial_reference; CREATE UNIQUE INDEX non_null_reference ON payments(external_ref) WHERE external_ref IS NOT NULL",
  )
  expect(compareContractMetadata(db, contract).status).toBe("unresolved")
})

test("expression index does not prove uniqueness of the named column", () => {
  using db = new Database(":memory:")
  db.exec(
    "CREATE TABLE payments(id INTEGER PRIMARY KEY, external_ref TEXT); CREATE UNIQUE INDEX expr ON payments(substr(external_ref,1,1))",
  )
  expect(compareContractMetadata(db, contract).status).toBe("mismatch")
})

test("checks composite foreign-key pairing and delete action from the real schema", () => {
  using db = new Database(":memory:")
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE parent(a TEXT,b TEXT,PRIMARY KEY(a,b)); CREATE TABLE child(id INTEGER PRIMARY KEY,a TEXT,b TEXT,FOREIGN KEY(a,b) REFERENCES parent(a,b) ON DELETE CASCADE)",
  )
  const declared = [
    {
      name: "child",
      columns: ["id", "a", "b"],
      primary: ["id"],
      unique: [["id"]],
      foreign: [{ columns: ["a", "b"], target: "parent", targetColumns: ["a", "b"], onDelete: "cascade" }],
    },
  ]
  expect(compareContractMetadata(db, declared).status).toBe("matched")
  const wrongAction = [{ ...declared[0]!, foreign: [{ ...declared[0]!.foreign[0]!, onDelete: "restrict" }] }]
  expect(compareContractMetadata(db, wrongAction).findings[0]?.clause).toBe("foreign")
  const wrongPairing = [{ ...declared[0]!, foreign: [{ ...declared[0]!.foreign[0]!, targetColumns: ["b", "a"] }] }]
  expect(compareContractMetadata(db, wrongPairing).status).toBe("mismatch")
})

test("handles quoted identifiers and rejects absent tables and empty contracts", () => {
  using db = new Database(":memory:")
  db.exec('CREATE TABLE "a""b"("i""d" INTEGER PRIMARY KEY)')
  expect(
    compareContractMetadata(db, [{ name: 'a"b', columns: ['i"d'], primary: ['i"d'], unique: [], foreign: [] }]).status,
  ).toBe("matched")
  expect(compareContractMetadata(db, contract).status).toBe("mismatch")
  expect(() => compareContractMetadata(db, [])).toThrow("requires declared tables")
})

test("does not claim to check business CHECK constraints or transaction behavior", () => {
  using db = new Database(":memory:")
  db.exec("CREATE TABLE payments(id INTEGER PRIMARY KEY, external_ref TEXT UNIQUE)")
  const result = compareContractMetadata(db, contract)
  expect(result.covered).not.toContain("CHECK constraints")
  expect(result).not.toHaveProperty("passed")
})
