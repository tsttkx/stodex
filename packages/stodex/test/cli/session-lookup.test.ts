import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import path from "node:path"
import { SessionID } from "@stodex-ai/schema/session-id"
import { directoryToStorage } from "@stodex-ai/core/database/path"
import { SessionLookup } from "../../src/cli/tui/session-lookup"
import { tmpdir } from "../fixture/fixture"

test("terminal lookup reads current durable placement without migrating or loading the database runtime", async () => {
  await using temp = await tmpdir()
  const filename = path.join(temp.path, "sessions.db")
  await (async () => {
    const { Database } = await import("@stodex-ai/core/database/database")
    await Effect.runPromise(Database.Service.pipe(Effect.provide(Database.layerFromPath(filename))))
  })()
  const db = new Database(filename)
  try {
    db.run("INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, 1, 1, '[]')",
      ["global", directoryToStorage(temp.path)])
    const add = (id: string, updated: number, metadata = {}, parent: string | null = null, archived: number | null = null) =>
      db.run("INSERT INTO session (id, project_id, directory, slug, title, version, time_created, time_updated, metadata, parent_id, time_archived) VALUES (?, 'global', ?, ?, ?, 'test', 1, ?, ?, ?, ?)",
        [id, directoryToStorage(temp.path), id, id, updated, JSON.stringify(metadata), parent, archived])
    add("ses_owner", 1)
    add("ses_web", 2, { webSession: true, webHostSessionID: "ses_owner" })
    add("ses_child", 100, { webSession: true, webHostSessionID: "ses_owner" }, "ses_owner")
    add("ses_archived", 101, {}, null, 1)
    add("ses_workflow", 1, { webSession: true, webHostSessionID: "ses_owner", staticWorkflow: {} })
    add("ses_missing_owner", 1, { webSession: true, webHostSessionID: "ses_absent" })
    expect(SessionLookup.latest(temp.path, filename)).toEqual({ sessionID: "ses_web" })
    expect(SessionLookup.latest(path.join(temp.path, "other"), filename)).toEqual({ sessionID: undefined })
    expect(SessionLookup.placement(SessionID.make("ses_web"), "ignored", filename))
      .toEqual({ sessionID: SessionID.make("ses_owner"), directory: temp.path })
    for (const id of ["ses_owner", "ses_child", "ses_workflow", "ses_absent"])
      expect(SessionLookup.placement(SessionID.make(id), temp.path, filename)).toEqual({ sessionID: SessionID.make(id), directory: temp.path })
    expect(SessionLookup.placement(SessionID.make("ses_missing_owner"), temp.path, filename)).toBeUndefined()
    const migrations = db.query<{ id: string; time_completed: number }, []>("SELECT * FROM migration ORDER BY id").all()
    for (const migration of [migrations[0]!, migrations.at(-1)!]) {
      db.run("DELETE FROM migration WHERE id = ?", [migration.id])
      expect(SessionLookup.latest(temp.path, filename)).toBeUndefined()
      expect(SessionLookup.placement(SessionID.make("ses_web"), temp.path, filename)).toBeUndefined()
      db.run("INSERT INTO migration (id, time_completed) VALUES (?, ?)", [migration.id, migration.time_completed])
    }
    add("ses_newest", 3)
    expect(SessionLookup.latest(temp.path, filename)).toEqual({ sessionID: "ses_newest" })
    db.run("UPDATE session SET metadata = ? WHERE id = 'ses_web'", [JSON.stringify({ webSession: true, webHostSessionID: "ses_newest" })])
    expect(SessionLookup.placement(SessionID.make("ses_web"), temp.path, filename)?.sessionID).toBe(SessionID.make("ses_newest"))
    db.run("PRAGMA wal_checkpoint(TRUNCATE)")
  } finally {
    db.close()
  }
  const before = Bun.hash(await Bun.file(filename).arrayBuffer())
  const script = path.join(temp.path, "lookup.ts")
  await Bun.write(script, `
    Bun.plugin({ name: "lookup-values-only", setup(build) {
      build.onLoad({ filter: /[\\\\/](effect|drizzle-orm)(@|[\\\\/])/ }, () => {
        throw new Error("Terminal lookup loaded Effect or Drizzle")
      })
      build.onLoad({ filter: /core[\\\\/]src[\\\\/]database[\\\\/](database|migration(?:\\.gen)?)\\.ts$/ }, () => {
        throw new Error("Terminal lookup loaded the database or migration runtime")
      })
      build.onLoad({ filter: /core[\\\\/]src[\\\\/]database[\\\\/]migration[\\\\/]/ }, () => {
        throw new Error("Terminal lookup loaded a migration implementation")
      })
    } })
    const { SessionLookup } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/cli/tui/session-lookup.ts"))})
    if (SessionLookup.latest(${JSON.stringify(temp.path)}, ${JSON.stringify(filename)})?.sessionID !== "ses_newest") throw new Error("lookup failed")
    const placement = SessionLookup.placement("ses_web", "ignored", ${JSON.stringify(filename)})
    if (placement?.sessionID !== "ses_newest" || placement.directory !== ${JSON.stringify(temp.path)}) throw new Error("owner lookup failed")
  `)
  const child = Bun.spawn([process.execPath, "run", script], { stdout: "pipe", stderr: "pipe" })
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(error).toBe("")
  expect(code).toBe(0)
  expect(Bun.hash(await Bun.file(filename).arrayBuffer())).toBe(before)
}, 30_000)

test("terminal lookup falls back for missing, old, corrupt and in-memory databases", async () => {
  await using temp = await tmpdir()
  const missing = path.join(temp.path, "missing.db")
  expect(SessionLookup.latest(temp.path, missing)).toBeUndefined()
  expect(await Bun.file(missing).exists()).toBeFalse()
  expect(SessionLookup.latest(temp.path, ":memory:")).toBeUndefined()
  const old = path.join(temp.path, "old.db")
  const db = new Database(old)
  db.run("CREATE TABLE session (id TEXT)")
  db.close()
  expect(SessionLookup.latest(temp.path, old)).toBeUndefined()
  expect(SessionLookup.placement(SessionID.make("ses_old"), temp.path, old)).toBeUndefined()
  const corrupt = path.join(temp.path, "corrupt.db")
  await Bun.write(corrupt, "invalid database")
  expect(SessionLookup.latest(temp.path, corrupt)).toBeUndefined()
})
