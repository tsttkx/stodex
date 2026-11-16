import { afterEach, expect } from "bun:test"
import path from "node:path"
import { lstat, mkdir, rm, symlink, unlink } from "node:fs/promises"
import { eq, sql } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { ContextReport } from "@stodex-ai/schema/context-report"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionTable, SessionInputTable, SessionMessageTable } from "@stodex-ai/core/session/sql"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { Global } from "@stodex-ai/core/global"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Session } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { Project } from "@/project/project"
import { SessionPlanResult, UsageFact } from "@/server/routes/instance/httpapi/groups/web-session-context-plan"
import { testEffect } from "../lib/effect"
import { disposeAllInstances, tmpdir, tmpdirScoped, provideInstanceEffect } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(
    httpApiLayer,
    AppNodeBuilder.build(
      LayerNode.group([InstanceStore.node, Project.node, Session.node, Database.node, CrossSpawnSpawner.node]),
      [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })]],
    ),
  ),
)
// File symlinks require a Windows host privilege. Probe the real capability;
// directory junctions below cover a separate boundary, not this file-link case.
const fileSymlinks = await (async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "target.txt"), "symlink capability probe")
  return await symlink(path.join(tmp.path, "target.txt"), path.join(tmp.path, "link.txt"), "file").then(
    () => true,
    (error: unknown) => {
      if (process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM")
        return false
      throw error
    },
  )
})()
const symlinkIt = fileSymlinks ? it.live : it.live.skip
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live(
  "Web usage returns only numeric measurements, with native precedence and archived root history",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const session = yield* Session.use.create({ title: "Calendar" }).pipe(provideInstanceEffect(directory))
      const database = yield* Database.Service
      const db = database.db
      const id = session.id
      yield* db.run(sql`update session set time_archived=100 where id=${id}`).pipe(Effect.orDie)
      yield* db
        .run(
          sql`insert into message(id,session_id,time_created,time_updated,data) values
      ('msg_calendar_duplicate',${id},10,10,'{"role":"assistant","modelID":"stale","tokens":{"input":55}}'),
      ('msg_calendar_old',${id},10,10,'{"role":"user","time":{"created":10}}')`,
        )
        .pipe(Effect.orDie)
      yield* db
        .run(
          sql`insert into session_message(id,session_id,type,seq,time_created,time_updated,data) values
      ('msg_calendar_duplicate',${id},'assistant',1,20,20,'{"model":{"id":"test"},"tokens":{"input":2,"output":3,"cache":{"read":1}},"cost":99,"costKnown":false,"content":[{"type":"tool","name":"private-tool"},{"type":"text","text":"private-text"}]}'),
      ('msg_calendar_switch',${id},'model-switched',2,30,30,'{}')`,
        )
        .pipe(Effect.orDie)
      const response = yield* requestInDirectory("/web/activity/usage", directory)
      expect(response.status).toBe(200)
      const rows = Schema.decodeUnknownSync(Schema.Array(UsageFact))(yield* response.json).filter(
        (row) => row.sessionID === id,
      )
      expect(rows.toSorted((a, b) => a.created - b.created)).toEqual([
        {
          sessionID: id,
          created: 10,
          role: "user",
          model: "unknown",
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          tools: 0,
        },
        {
          sessionID: id,
          created: 20,
          role: "assistant",
          model: "test",
          input: 2,
          output: 3,
          cacheRead: 1,
          cacheWrite: 0,
          cost: 0,
          tools: 1,
        },
      ])
    }),
  30_000,
)

it.live(
  "Web context reads real memory sources in a draft without creating any session",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "STODEX.md"), "actual-context-memory-marker\n".repeat(20)),
      )
      const database = yield* Database.Service
      const before = yield* database.db.select().from(SessionTable).all().pipe(Effect.orDie)
      const response = yield* requestInDirectory("/web/session/context", directory)
      expect(response.status).toBe(200)
      const data = Schema.decodeUnknownSync(Schema.toCodecJson(ContextReport))(yield* response.json)
      expect(data.memoryFiles.some((item) => item.path === path.join(directory, "STODEX.md") && item.tokens > 0)).toBe(
        true,
      )
      expect(data.model).toBe("No model")
      expect(yield* database.db.select().from(SessionTable).all().pipe(Effect.orDie)).toEqual(before)
      expect(yield* database.db.select().from(SessionInputTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }),
  30_000,
)

it.live(
  "Web context reads unadopted legacy history without runtime creation or hiding its messages",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const session = yield* Session.use.create({ title: "Legacy context" }).pipe(provideInstanceEffect(directory))
      yield* Effect.gen(function* () {
        const service = yield* Session.Service
        const message = yield* service.updateMessage({
          id: MessageID.ascending(),
          sessionID: session.id,
          role: "user",
          agent: "general",
          model: { providerID: ProviderV2.ID.make("fixture"), modelID: ModelV2.ID.make("fixture") },
          time: { created: Date.now() },
        })
        yield* service.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: message.id,
          type: "text",
          text: "Legacy-only context is real and must be counted. ".repeat(20),
        })
      }).pipe(provideInstanceEffect(directory))
      const database = yield* Database.Service
      const before = yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, session.id))
        .get()
        .pipe(Effect.orDie)
      const response = yield* requestInDirectory(`/web/session/context?sessionID=${session.id}`, directory)
      expect(response.status).toBe(200)
      const data = Schema.decodeUnknownSync(Schema.toCodecJson(ContextReport))(yield* response.json)
      expect(data.messageBreakdown?.userMessageTokens).toBeGreaterThan(150)
      expect(
        yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get().pipe(Effect.orDie),
      ).toEqual(before)
      expect(yield* database.db.select().from(SessionMessageTable).all().pipe(Effect.orDie)).toHaveLength(0)
      expect(yield* database.db.select().from(SessionInputTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }),
  30_000,
)

it.live(
  "Session plan uses its canonical file, preserves CRLF, reports conflicts and rejects another directory",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const other = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const session = yield* Session.use.create({ title: "Plan audit" }).pipe(provideInstanceEffect(directory))
      const file = path.join(Global.make().plans, `${session.time.created}-${session.slug}.md`)
      yield* Effect.promise(() => Bun.write(file, "# Plan\r\noriginal\r\n"))
      yield* Effect.addFinalizer(() => Effect.promise(() => rm(file, { force: true })))
      const response = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory)
      expect(response.status).toBe(200)
      const original = Schema.decodeUnknownSync(SessionPlanResult)(yield* response.json)
      expect(original).toEqual({ path: file, exists: true, content: "# Plan\r\noriginal\r\n" })
      const write = (expectedContent: string, content: string) =>
        requestInDirectory(`/web/session/${session.id}/plan`, directory, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedContent, content }),
        })
      const saved = yield* write(original.content, "# Plan\r\nupdated\r\n")
      expect({ status: saved.status, body: yield* saved.json }).toEqual({
        status: 200,
        body: { path: file, exists: true, content: "# Plan\r\nupdated\r\n" },
      })
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("# Plan\r\nupdated\r\n")
      const conflict = yield* write(original.content, "must not overwrite")
      expect(conflict.status).toBe(409)
      yield* conflict.text
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("# Plan\r\nupdated\r\n")
      const wrongDirectory = yield* requestInDirectory(`/web/session/${session.id}/plan`, other)
      expect(wrongDirectory.status).toBe(400)
      yield* wrongDirectory.text
      const wrongWrite = yield* requestInDirectory(`/web/session/${session.id}/plan`, other, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedContent: "# Plan\r\nupdated\r\n", content: "wrong directory" }),
      })
      expect(wrongWrite.status).toBe(400)
      yield* wrongWrite.text
      const wrongQuery = yield* requestInDirectory(
        `/web/session/${session.id}/plan?directory=${encodeURIComponent(other)}`,
        directory,
      )
      expect(wrongQuery.status).toBe(400)
      yield* wrongQuery.text
      const encodedHeader = yield* requestInDirectory(`/web/session/${session.id}/plan`, encodeURIComponent(directory))
      expect(encodedHeader.status).toBe(200)
      yield* encodedHeader.text
      const wrongContext = yield* requestInDirectory(`/web/session/context?sessionID=${session.id}`, other)
      expect(wrongContext.status).toBe(400)
      yield* wrongContext.text
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("# Plan\r\nupdated\r\n")
    }),
  30_000,
)

symlinkIt(
  "Session plan rejects an external symlink and never writes to its target",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const session = yield* Session.use.create({ title: "Plan symlink audit" }).pipe(provideInstanceEffect(directory))
      const file = path.join(Global.make().plans, `${session.time.created}-${session.slug}.md`)
      const external = path.join(directory, "unrelated.md")
      yield* Effect.promise(async () => {
        await mkdir(Global.make().plans, { recursive: true })
        await Bun.write(external, "unrelated")
        await symlink(external, file, "file")
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => rm(file, { force: true })))
      const read = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory)
      expect(read.status).toBe(400)
      yield* read.text
      const write = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedContent: "unrelated", content: "unsafe" }),
      })
      expect(write.status).toBe(400)
      yield* write.text
      expect(yield* Effect.promise(() => Bun.file(external).text())).toBe("unrelated")
    }),
  30_000,
)
;(process.platform === "win32" ? it.live : it.live.skip)(
  "Session plan does not expose or overwrite a Windows leaf junction target",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const session = yield* Session.use.create({ title: "Plan junction audit" }).pipe(provideInstanceEffect(directory))
      const file = path.join(Global.make().plans, `${session.time.created}-${session.slug}.md`)
      const external = path.join(directory, "external")
      const sentinel = path.join(external, "unrelated.md")
      yield* Effect.promise(async () => {
        await mkdir(Global.make().plans, { recursive: true })
        await mkdir(external)
        await Bun.write(sentinel, "keep junction target")
        await symlink(external, file, "junction")
      })
      // Unlink only the junction itself, never recursively remove its target.
      yield* Effect.addFinalizer(() => Effect.promise(() => unlink(file)))
      expect((yield* Effect.promise(() => lstat(file))).isSymbolicLink()).toBe(true)
      const read = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory)
      expect(read.status).toBe(200)
      expect(Schema.decodeUnknownSync(SessionPlanResult)(yield* read.json)).toEqual({
        path: file,
        exists: false,
        content: "",
      })
      const write = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedContent: "", content: "unsafe" }),
      })
      expect(write.status).toBe(400)
      yield* write.text
      expect((yield* Effect.promise(() => lstat(file))).isSymbolicLink()).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(sentinel).text())).toBe("keep junction target")
    }),
  30_000,
)

it.live(
  "Session plan does not create a missing plan and rejects non-text saves without modifying disk",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const session = yield* Session.use.create({ title: "Plan text boundary" }).pipe(provideInstanceEffect(directory))
      const file = path.join(Global.make().plans, `${session.time.created}-${session.slug}.md`)
      yield* Effect.addFinalizer(() => Effect.promise(() => rm(file, { force: true })))
      const missing = yield* requestInDirectory(`/web/session/${session.id}/plan`, directory)
      expect(missing.status).toBe(200)
      expect(Schema.decodeUnknownSync(SessionPlanResult)(yield* missing.json)).toEqual({
        path: file,
        exists: false,
        content: "",
      })
      const write = (content: string) =>
        requestInDirectory(`/web/session/${session.id}/plan`, directory, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedContent: "", content }),
        })
      const create = yield* write("must not create a plan")
      expect(create.status).toBe(400)
      yield* create.text
      expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
      yield* Effect.promise(() => Bun.write(file, ""))
      const binary = yield* write("invalid\0text")
      expect(binary.status).toBe(400)
      yield* binary.text
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("")
      const malformed = yield* write("invalid\ud800text")
      expect(malformed.status).toBe(400)
      yield* malformed.text
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("")
    }),
  30_000,
)
