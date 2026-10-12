import { afterEach, expect } from "bun:test"
import path from "node:path"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { eq } from "drizzle-orm"
import { Effect, FileSystem, Layer } from "effect"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(AppNodeBuilder.build(LayerNode.group([Session.node, Database.node])), httpApiLayer),
)

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.instance(
  "resume metadata isolates exact working directories through search and paired pagination while Web remains global",
  () =>
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const fs = yield* FileSystem.FileSystem
      const template = yield* sessions.create({ title: "Template" })
      const row = yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, template.id))
        .get()
        .pipe(Effect.orDie)
      if (!row) throw new Error("Missing session fixture")
      const directory = path.join(tmp.directory, "app")
      const sibling = path.join(tmp.directory, "app-other")
      const nested = path.join(directory, "nested")
      yield* fs.makeDirectory(nested, { recursive: true })
      yield* fs.makeDirectory(sibling, { recursive: true })
      const entries = [
        { id: SessionID.make("ses_directory_z"), directory, title: "New session" },
        { id: SessionID.make("ses_directory_a"), directory, title: "shared CLI task" },
        { id: SessionID.make("ses_sibling_z"), directory: sibling, title: "shared other task" },
        { id: SessionID.make("ses_nested_z"), directory: nested, title: "shared nested task" },
      ]
      // All rows deliberately share one Git project; directory filtering must not widen to its root or a path prefix.
      yield* database.db
        .insert(SessionTable)
        .values(entries.map((entry) => ({ ...row, ...entry, slug: entry.id, time_updated: 1000 })))
        .run()
        .pipe(Effect.orDie)
      // Web-native message storage must yield the same resumable root as CLI history.
      const message: Omit<(typeof SessionMessage.User)["Encoded"], "id" | "type"> = {
        text: "shared Web task", time: { created: 1 },
      }
      yield* database.db
        .insert(SessionMessageTable)
        .values({
          id: SessionMessage.ID.create(),
          session_id: entries[0]!.id,
          seq: 1,
          type: "user",
          data: message,
        })
        .run()
        .pipe(Effect.orDie)
      const base = { directory: directory.replaceAll("\\", "/"), roots: "true", limit: "1", search: "shared" }
      const first = yield* requestInDirectory(`/experimental/session?${new URLSearchParams(base)}`, sibling)
      expect(first.status).toBe(200)
      const firstRows = (yield* first.json) as Session.GlobalInfo[]
      expect(firstRows.map((item) => [item.id, item.title, item.directory])).toEqual([
        [entries[0]!.id, "shared Web task", directory],
      ])
      expect(first.headers["x-next-cursor"]).toBe("1000")
      expect(first.headers["x-next-cursor-id"]).toBe(entries[0]!.id)
      const next = yield* requestInDirectory(
        `/experimental/session?${new URLSearchParams({
          ...base,
          cursor: first.headers["x-next-cursor"]!,
          cursorID: first.headers["x-next-cursor-id"]!,
        })}`,
        sibling,
      )
      expect(next.status).toBe(200)
      expect(((yield* next.json) as Session.GlobalInfo[]).map((item) => item.id)).toEqual([entries[1]!.id])
      expect(next.headers["x-next-cursor"]).toBeUndefined()
      const other = yield* requestInDirectory(
        `/experimental/session?${new URLSearchParams({ ...base, directory: sibling })}`,
        directory,
      )
      expect(other.status).toBe(200)
      expect(((yield* other.json) as Session.GlobalInfo[]).map((item) => item.id)).toEqual([entries[2]!.id])
      const listing = yield* requestInDirectory(
        `/session?${new URLSearchParams({ directory: base.directory, roots: "true" })}`,
        sibling,
      )
      expect(listing.status).toBe(200)
      expect(((yield* listing.json) as Session.Info[]).map((item) => item.id).sort()).toEqual([
        entries[1]!.id,
        entries[0]!.id,
      ])
      const global = yield* requestInDirectory("/experimental/session?roots=true&search=shared&limit=100", directory)
      expect(global.status).toBe(200)
      expect(((yield* global.json) as Session.GlobalInfo[]).map((item) => item.id).sort()).toEqual(
        entries.map((item) => item.id).sort(),
      )
    }),
  { git: true, config: { formatter: false, lsp: false } },
)
