import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { SqlClient } from "effect/unstable/sql"
import { NodeSqliteClient } from "../src/index.ts"

test("SQL preparation errors remain recoverable typed failures for rows and values", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      for (const query of [sql.unsafe("select * from missing_table"), sql.unsafe("select * from missing_table").values]) {
        const error = yield* Effect.flip(query)
        assert.equal(error._tag, "SqlError")
      }
      const rows = yield* sql.unsafe<{ value: number }>("select 42 as value")
      assert.equal(rows[0]?.value, 42)
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  )
})

test("a failed transaction rolls back and releases the connection", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe("create table records (value integer)")
      const error = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe("insert into records values (1)")
          yield* sql.unsafe("invalid SQL")
        }),
      ).pipe(Effect.flip)
      assert.equal(error._tag, "SqlError")
      assert.equal((yield* sql.unsafe("select * from records")).length, 0)
      yield* sql.unsafe("insert into records values (2)")
      assert.equal((yield* sql.unsafe<{ value: number }>("select * from records"))[0]?.value, 2)
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  )
})
