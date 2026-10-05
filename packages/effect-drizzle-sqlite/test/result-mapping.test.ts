import { SqliteClient } from "@effect/sql-sqlite-bun"
import { expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { EffectDrizzleSqlite } from "../src"

const users = sqliteTable("mapping_users", { id: integer().primaryKey(), name: text() })
const details = sqliteTable("mapping_details", { user_id: integer().primaryKey(), note: text() })

for (const jit of [false, true]) {
  test(`decoded JSON null does not mean the joined row is missing: jit=${jit}`, async () => {
    const jsonDetails = sqliteTable("json_details", { user_id: integer(), payload: text({ mode: "json" }) })
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults({ jit })
        yield* db.run(sql`create table mapping_users (id integer primary key, name text)`)
        yield* db.run(sql`create table json_details (user_id integer, payload text)`)
        yield* db.insert(users).values([{ id: 1 }, { id: 2 }])
        yield* db.run(sql`insert into json_details values (1, 'null')`)
        const rows = yield* db
          .select({ id: users.id, detail: { payload: jsonDetails.payload } })
          .from(users)
          .leftJoin(jsonDetails, eq(users.id, jsonDetails.user_id))
          .orderBy(users.id)
        expect(rows).toEqual([
          { id: 1, detail: { payload: null } },
          { id: 2, detail: null },
        ])
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    )
  })
  test(`left join preserves present rows when the first projected field is null: jit=${jit}`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults({ jit })
        yield* db.run(sql`create table mapping_users (id integer primary key, name text)`)
        yield* db.run(sql`create table mapping_details (user_id integer primary key, note text)`)
        yield* db.insert(users).values([{ id: 1 }, { id: 2 }])
        yield* db.insert(details).values({ user_id: 1, note: null })
        const query = db
          .select({ id: users.id, detail: { note: details.note, user_id: details.user_id } })
          .from(users)
          .leftJoin(details, eq(users.id, details.user_id))
          .orderBy(users.id)
        expect(yield* query).toEqual([
          { id: 1, detail: { note: null, user_id: 1 } },
          { id: 2, detail: null },
        ])
        expect(yield* query.get()).toEqual({ id: 1, detail: { note: null, user_id: 1 } })
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    )
  })

  for (const alias of ["__proto__", "constructor", "toString"]) {
    test(`nested selection alias ${alias} is an own property: jit=${jit}`, async () => {
      const inherited = alias === "__proto__" ? Object.prototype : Reflect.get(Object.prototype, alias)
      const previous = Object.getOwnPropertyDescriptor(inherited, "stodex_sql_alias_regression")
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const db = yield* EffectDrizzleSqlite.makeWithDefaults({ jit })
            yield* db.run(sql`create table mapping_users (id integer primary key, name text)`)
            yield* db.insert(users).values({ id: 1, name: "Ada" })
            const rows = yield* db
              .select(Object.fromEntries([[alias, { stodex_sql_alias_regression: users.name }]]))
              .from(users)
            expect(Object.hasOwn(rows[0]!, alias)).toBe(true)
            expect(Reflect.get(rows[0]!, alias)).toEqual({ stodex_sql_alias_regression: "Ada" })
            expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype)
            expect(Object.getOwnPropertyDescriptor(inherited, "stodex_sql_alias_regression")).toEqual(previous)
          }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
        )
      } finally {
        if (previous) Object.defineProperty(inherited, "stodex_sql_alias_regression", previous)
        else Reflect.deleteProperty(inherited, "stodex_sql_alias_regression")
      }
    })
  }

  test(`scalar __proto__ alias remains enumerable data: jit=${jit}`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults({ jit })
        yield* db.run(sql`create table mapping_users (id integer primary key, name text)`)
        yield* db.insert(users).values({ id: 1, name: "Ada" })
        const row = yield* db
          .select({ ["__proto__"]: users.name })
          .from(users)
          .get()
        expect(JSON.stringify(row)).toBe('{"__proto__":"Ada"}')
        expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    )
  })
}
