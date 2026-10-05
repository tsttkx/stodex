import { SqliteClient } from "@effect/sql-sqlite-bun"
import { expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { Reactivity } from "effect/unstable/reactivity"
import { SqlClient } from "effect/unstable/sql"
import { EffectDrizzleSqlite } from "../src"
import { withReplicas } from "../src/sqlite-core/effect/db"

const users = sqliteTable("users", { id: integer().primaryKey(), name: text(), active: integer() })

test("CTE writes use the primary while CTE reads use the replica", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const primaryClient = yield* SqliteClient.make({ filename: ":memory:" })
      const replicaClient = yield* SqliteClient.make({ filename: ":memory:" })
      const primary = yield* EffectDrizzleSqlite.makeWithDefaults().pipe(
        Effect.provideService(SqlClient.SqlClient, primaryClient),
      )
      const replica = yield* EffectDrizzleSqlite.makeWithDefaults().pipe(
        Effect.provideService(SqlClient.SqlClient, replicaClient),
      )
      yield* primary.run(sql`create table users (id integer primary key, name text, active integer)`)
      yield* replica.run(sql`create table users (id integer primary key, name text, active integer)`)
      yield* primary.insert(users).values({ id: 1, name: "primary" })
      yield* replica.insert(users).values({ id: 1, name: "replica" })
      const db = withReplicas(primary, [replica])
      const cte = db.$with("source").as(db.select({ id: users.id }).from(users))
      expect(yield* db.with(cte).select({ name: users.name }).from(users)).toEqual([{ name: "replica" }])
      yield* db.with(cte).insert(users).values({ id: 2, name: "inserted" })
      expect(yield* primary.select({ name: users.name }).from(users).where(eq(users.id, 2))).toEqual([
        { name: "inserted" },
      ])
      yield* db.with(cte).update(users).set({ name: "updated" }).where(eq(users.id, 2))
      expect(yield* primary.select({ name: users.name }).from(users).where(eq(users.id, 2))).toEqual([
        { name: "updated" },
      ])
      yield* db.with(cte).delete(users).where(eq(users.id, 2))
      expect(yield* primary.select({ name: users.name }).from(users)).toEqual([{ name: "primary" }])
      expect(yield* replica.select({ name: users.name }).from(users)).toEqual([{ name: "replica" }])
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  )
})

test("conflict-do-nothing supports a partial unique index predicate", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run(sql`create table users (id integer primary key, name text, active integer)`)
      yield* db.run(sql`create unique index active_names on users(name) where active = 1`)
      yield* db.insert(users).values({ id: 1, name: "Ada", active: 1 })
      yield* db
        .insert(users)
        .values({ id: 2, name: "Ada", active: 1 })
        .onConflictDoNothing({ target: users.name, where: sql`active = 1` })
      yield* db
        .insert(users)
        .values({ id: 3, name: "Ada", active: 0 })
        .onConflictDoNothing({ target: users.name, where: sql`active = 1` })
      expect(yield* db.select({ id: users.id }).from(users).orderBy(users.id)).toEqual([{ id: 1 }, { id: 3 }])
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  )
})

test("update join callbacks receive the target and FROM columns", async () => {
  const details = sqliteTable("details", { user_id: integer(), note: text() })
  const flags = sqliteTable("flags", { detail_id: integer() })
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run(sql`create table users (id integer primary key, name text, active integer)`)
      yield* db.run(sql`create table details (user_id integer, note text)`)
      yield* db.run(sql`create table flags (detail_id integer)`)
      yield* db.insert(users).values({ id: 1, name: "before" })
      yield* db.insert(details).values({ user_id: 1, note: "after" })
      yield* db.insert(flags).values({ detail_id: 1 })
      yield* db
        .update(users)
        .set({ name: details.note })
        .from(details)
        .innerJoin(flags, (target, from) => {
          expect(target.id).toBe(users.id)
          expect(from.user_id).toBe(details.user_id)
          return eq(from.user_id, flags.detail_id)
        })
        .where(eq(users.id, details.user_id))
      expect(yield* db.select({ name: users.name }).from(users)).toEqual([{ name: "after" }])
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  )
})
