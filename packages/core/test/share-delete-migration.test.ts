import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { DatabaseMigration } from "../src/database/migration"
import shareDelete from "../src/database/migration/20261004164944_share-delete"
import { SessionShareDeleteTable, SessionShareTable } from "../src/share/sql"
import { SessionSchema } from "../src/session/schema"
import { Project } from "../src/project"
import { testEffect } from "./lib/effect"

const it = testEffect(SqliteClient.layer({ filename: ":memory:", disableWAL: true }))

it.live("share cleanup migration preserves active ownership and survives Session/project deletion", () =>
  Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    yield* db.run(sql`PRAGMA foreign_keys = ON`)
    yield* db.run(sql`CREATE TABLE project (id TEXT PRIMARY KEY)`)
    yield* db.run(
      sql`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT REFERENCES project(id) ON DELETE CASCADE)`,
    )
    yield* db.run(sql`CREATE TABLE session_share (
      session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
      id TEXT NOT NULL, secret TEXT NOT NULL, url TEXT NOT NULL, destination TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
    )`)
    yield* db.run(sql`INSERT INTO project VALUES ('prj_previous')`)
    yield* db.run(sql`INSERT INTO session VALUES ('ses_previous', 'prj_previous')`)
    yield* db.run(sql`INSERT INTO session_share VALUES (
      'ses_previous', 'share-previous', 'fixture-secret', 'https://viewer.example.invalid/previous',
      '{"base_url":"https://api.example.invalid","api":"legacy"}', 10, 20
    )`)
    const previous = yield* db.select().from(SessionShareTable).all()
    yield* DatabaseMigration.applyOnly(db, [shareDelete])
    expect(yield* db.select().from(SessionShareTable).all()).toEqual(previous)
    yield* db
      .insert(SessionShareDeleteTable)
      .values({
        id: "fixture-delete-operation",
        session_id: SessionSchema.ID.make("ses_previous"),
        share_id: "share-previous",
        secret: "fixture-secret",
        url: "https://viewer.example.invalid/previous",
        destination: previous[0]!.destination,
        project_id: Project.ID.make("prj_previous"),
        directory: process.cwd(),
      })
      .run()
    yield* db.run(sql`DELETE FROM project WHERE id = 'prj_previous'`)
    expect(yield* db.select().from(SessionShareTable).all()).toEqual([])
    expect(yield* db.all(sql`SELECT * FROM session`)).toEqual([])
    expect((yield* db.select().from(SessionShareDeleteTable).get())?.secret).toBe("fixture-secret")
    expect((yield* db.select().from(SessionShareDeleteTable).get())?.destination).toEqual(previous[0]!.destination)
    yield* DatabaseMigration.applyOnly(db, [shareDelete])
    expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(yield* db.all(sql`SELECT id FROM migration`)).toEqual([{ id: shareDelete.id }])
    expect(
      yield* db.all(
        sql`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_share_delete' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      ),
    ).toEqual([{ name: "session_share_delete_placement_idx" }, { name: "session_share_delete_session_idx" }])
  }),
)
