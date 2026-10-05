import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { DatabaseMigration } from "../src/database/migration"
import shareOrigin from "../src/database/migration/20261004152722_share-origin"
import { SessionShareTable } from "../src/share/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(SqliteClient.layer({ filename: ":memory:", disableWAL: true }))

it.live("adding share destination preserves old URLs, secrets, timestamps, and rows", () =>
  Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    yield* db.run(sql`CREATE TABLE session (id TEXT PRIMARY KEY)`)
    yield* db.run(
      sql`CREATE TABLE session_share (session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE, id TEXT NOT NULL, secret TEXT NOT NULL, url TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`,
    )
    yield* db.run(sql`INSERT INTO session VALUES ('existing')`)
    yield* db.run(
      sql`INSERT INTO session_share VALUES ('existing', 'share-existing', 'fixture-secret', 'https://viewer.example.invalid/share-existing', 10, 20)`,
    )
    yield* DatabaseMigration.applyOnly(db, [shareOrigin])
    expect(yield* db.select().from(SessionShareTable).all()).toEqual([
      {
        session_id: "existing",
        id: "share-existing",
        secret: "fixture-secret",
        url: "https://viewer.example.invalid/share-existing",
        time_created: 10,
        time_updated: 20,
        destination: null,
      },
    ])
    yield* db
      .update(SessionShareTable)
      .set({
        destination: { base_url: "https://api.example.invalid", api: "console", account_id: "account", org_id: "org" },
      })
      .run()
    yield* DatabaseMigration.applyOnly(db, [shareOrigin])
    expect((yield* db.select().from(SessionShareTable).get())?.destination).toEqual({
      base_url: "https://api.example.invalid",
      api: "console",
      account_id: "account",
      org_id: "org",
    })
    expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(yield* db.all(sql`SELECT id FROM migration`)).toEqual([{ id: shareOrigin.id }])
  }),
)
