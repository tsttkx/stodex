import { afterEach, describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber, FileSystem, Layer, Schedule } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { Session } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import { TestInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(AppNodeBuilder.build(LayerNode.group([Session.node, Database.node])), httpApiLayer),
)

describe("durable history in an unavailable directory", () => {
  afterEach(() => resetDatabase())

  it.instance(
    "interrupts pending interactive input without bootstrapping its missing workspace",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestInstance
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Pending historical input" })
        const id = SessionMessage.ID.create()
        yield* database.db
          .insert(SessionInputTable)
          .values({
            id,
            session_id: session.id,
            admitted_seq: 0,
            prompt: { text: "Pending user input", execution: { interactive: true } },
            delivery: "queue",
          })
          .run()
        yield* database.db
          .update(SessionTable)
          .set({ directory: path.join(directory.directory, "missing-runtime") })
          .where(eq(SessionTable.id, session.id))
          .run()
        const response = yield* requestInDirectory(
          `/api/session/${session.id}/interrupt?inputIDs=${id}`,
          directory.directory,
          { method: "POST" },
        )
        expect(response.status).toBe(200)
        expect(yield* response.json).toEqual({ cancelled: [id] })
        const row = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get()
        expect(row?.cancelled_seq).not.toBeNull()
        expect(row?.promoted_seq).toBeNull()
        expect(
          (yield* requestInDirectory("/api/session/ses_missing_stop_owner/interrupt", directory.directory, {
            method: "POST",
          })).status,
        ).toBe(404)
      }),
    { config: { formatter: false, lsp: false } },
  )

  it.instance(
    "rejects an already pending permission after its cached workspace disappears",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestInstance
        const fs = yield* FileSystem.FileSystem
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "Existing permission owner",
          permission: [{ permission: "bash", pattern: "*", action: "ask" }],
        })
        const workspace = path.join(directory.directory, "permission-workspace")
        yield* fs.makeDirectory(workspace)
        yield* database.db
          .update(SessionTable)
          .set({ directory: workspace })
          .where(eq(SessionTable.id, session.id))
          .run()
        const id = "per_missing_directory_reject"
        const pending = yield* requestInDirectory(`/api/session/${session.id}/permission`, directory.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, action: "bash", resources: ["echo permission-boundary"] }),
        }).pipe(Effect.forkChild)
        const observed = yield* Effect.gen(function* () {
          const response = yield* requestInDirectory(`/api/session/${session.id}/permission`, directory.directory)
          return yield* response.json
        }).pipe(
          Effect.repeat({
            until: (value) => JSON.stringify(value).includes(id),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("10 seconds"),
        )
        expect(observed).toMatchObject({ data: [{ id, sessionID: session.id }] })
        // Move only this test-owned child beside itself; the request keeps its original live Location owner.
        yield* fs.rename(workspace, path.join(directory.directory, "permission-workspace-removed"))
        const rejected = yield* requestInDirectory(
          `/api/session/${session.id}/permission/${id}/reply`,
          directory.directory,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reply: "reject" }),
          },
        )
        expect(rejected.status).toBe(204)
        const outcome = yield* Fiber.join(pending)
        expect(outcome.status).toBe(200)
        // Creation reports the original ask decision; rejection consumes the pending request.
        expect(yield* outcome.json).toMatchObject({ data: { id, effect: "ask" } })
        const remaining = yield* requestInDirectory(`/api/session/${session.id}/permission`, directory.directory)
        expect(yield* remaining.json).toEqual({ data: [] })
        expect(yield* fs.exists(workspace)).toBe(false)
      }),
    { config: { formatter: false, lsp: false, autoMemoryEnabled: false } },
    { timeout: 20000 },
  )

  for (const kind of ["native", "legacy", "mixed"] as const) {
    it.instance(
      `reads ${kind} history without a workspace runtime`,
      () =>
        Effect.gen(function* () {
          const directory = yield* TestInstance
          const fs = yield* FileSystem.FileSystem
          const database = yield* Database.Service
          const sessions = yield* Session.Service
          const session = yield* sessions.create({ title: `Historical ${kind}` })
          const nativeID = SessionMessage.ID.create()
          const legacyID = MessageID.ascending()
          if (kind !== "legacy") {
            const rows = [
              {
                id: nativeID,
                session_id: session.id,
                type: "user",
                seq: 1,
                data: { text: "Durable native history", time: { created: 1 } },
              },
            ] as const
            yield* database.db
              .insert(SessionMessageTable)
              .values([...rows])
              .run()
          }
          if (kind !== "native") {
            yield* sessions.updateMessage({
              id: legacyID,
              sessionID: session.id,
              role: "user",
              agent: "general",
              model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
              time: { created: 2 },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              sessionID: session.id,
              messageID: legacyID,
              type: "text",
              text: "Durable legacy history",
            })
          }
          const missing = path.join(directory.directory, "removed-workspace")
          yield* database.db
            .update(SessionTable)
            .set({ directory: missing })
            .where(eq(SessionTable.id, session.id))
            .run()
          const before = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get()
          const get = (route: string) => requestInDirectory(route, directory.directory)
          const info = yield* get(`/api/session/${session.id}`)
          expect(info.status).toBe(200)
          expect(yield* info.json).toMatchObject({ data: { id: session.id, location: { directory: missing } } })
          const native = yield* get(`/api/session/${session.id}/message?limit=1&order=asc`)
          expect(native.status).toBe(200)
          expect(yield* native.json).toMatchObject({
            data: kind === "legacy" ? [] : [{ id: nativeID, type: "user", text: "Durable native history" }],
          })
          const one = yield* get(`/api/session/${session.id}/message/${nativeID}`)
          expect(one.status).toBe(kind === "legacy" ? 404 : 200)
          if (kind !== "legacy")
            expect(yield* one.json).toMatchObject({ data: { id: nativeID, text: "Durable native history" } })
          const legacy = yield* get(`/session/${session.id}/message?limit=5`)
          expect(legacy.status).toBe(200)
          expect(yield* legacy.json).toMatchObject(
            kind === "native" ? [] : [{ info: { id: legacyID }, parts: [{ text: "Durable legacy history" }] }],
          )
          const other = yield* sessions.create({ title: "Other history owner" })
          expect((yield* get(`/api/session/${other.id}/message/${nativeID}`)).status).toBe(404)
          expect((yield* get("/api/session/ses_missing_history_owner/message")).status).toBe(404)
          expect((yield* get("/api/session/ses_missing_history_owner")).status).toBe(404)
          expect(yield* fs.exists(missing)).toBe(false)
          expect(yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get()).toEqual(
            before,
          )
        }),
      { config: { formatter: false, lsp: false } },
    )
  }

  it.instance(
    "path availability distinguishes absent directories and files without creating them",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestInstance
        const fs = yield* FileSystem.FileSystem
        const file = path.join(directory.directory, "ordinary-file.txt")
        yield* fs.writeFileString(file, "not a directory")
        for (const [target, status] of [
          [directory.directory, "available"],
          [path.join(directory.directory, "missing"), "missing"],
          [file, "not-directory"],
          // Windows reports ENOENT for a child below a regular file; POSIX reports ENOTDIR.
          [path.join(file, "child"), process.platform === "win32" ? "missing" : "not-directory"],
        ]) {
          const response = yield* requestInDirectory("/path", target)
          expect(response.status).toBe(200)
          const value = yield* response.json
          expect(value).toMatchObject({ directoryStatus: status })
          expect(value).toHaveProperty("directory")
          if (
            typeof value === "object" &&
            value !== null &&
            "directory" in value &&
            typeof value.directory === "string"
          )
            expect(value.directory.replaceAll("\\", "/")).toBe(target.replaceAll("\\", "/"))
        }
        expect(yield* fs.exists(path.join(directory.directory, "missing"))).toBe(false)
        expect(yield* fs.readFileString(file)).toBe("not a directory")
      }),
    { config: { formatter: false, lsp: false } },
  )
})
