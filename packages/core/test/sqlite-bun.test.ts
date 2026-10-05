import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/unstable/sql"
import { SqlError } from "effect/unstable/sql/SqlError"
import { layer } from "../src/database/sqlite.bun"

for (const mode of ["rows", "values"] as const) {
  test.each(["SELECT FROM", "SELECT * FROM missing_table"])(
    `SQLite ${mode} preparation failures remain typed and release the connection: %s`,
    async (query) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const statement = sql.unsafe(query)
          const result = yield* (mode === "rows" ? statement : statement.values).pipe(Effect.result)
          expect(result._tag).toBe("Failure")
          if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(SqlError)
          expect(yield* sql`SELECT ${1} AS value`).toEqual([{ value: 1 }])
        }).pipe(Effect.provide(layer({ filename: ":memory:" })), Effect.scoped),
      )
    },
  )
}

test("SQLite releases cached and overflow queries when its scope closes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-sqlite-cache-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE example (id INTEGER PRIMARY KEY, value TEXT)`
        yield* sql`INSERT INTO example VALUES (${1}, ${"first"})`
        // Keep statement results alive and exceed Bun's native cache capacity.
        const rows = yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index),
          (index) =>
            index % 2 === 0
              ? sql.unsafe(`SELECT value FROM example WHERE id = ? /* ${index} */`, [1])
              : sql.unsafe(`SELECT value FROM example WHERE id = ? /* ${index} */`, [1]).values,
        )
        expect(rows).toHaveLength(100)
        expect(rows[0]).toEqual([{ value: "first" }])
        expect(rows[99]).toEqual([["first"]])
        expect(yield* sql`SELECT value FROM example WHERE id = ${1}`).toEqual([{ value: "first" }])
      }).pipe(Effect.provide(layer({ filename: join(directory, "database.sqlite") })), Effect.scoped),
    )
    // This must work without forcing GC or waiting for native handles to expire.
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("SQLite reuses queries with current bindings and preserves rollback after a query failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE example (id INTEGER PRIMARY KEY, value TEXT)`
      const insert = (id: number, value: string) => sql`INSERT INTO example VALUES (${id}, ${value})`
      yield* insert(1, "first")
      yield* insert(2, "second")
      const failed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* insert(3, "rolled back")
            yield* insert(1, "duplicate")
          }),
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      yield* insert(3, "third")
      expect(yield* sql`SELECT value FROM example ORDER BY id`).toEqual([
        { value: "first" },
        { value: "second" },
        { value: "third" },
      ])
      const integer = sql`SELECT ${1} AS id`
      expect(yield* integer.pipe(Effect.provideService(SqlClient.SafeIntegers, true))).toEqual([{ id: 1n }])
      expect(yield* integer).toEqual([{ id: 1 }])
    }).pipe(Effect.provide(layer({ filename: ":memory:" })), Effect.scoped),
  )
})
