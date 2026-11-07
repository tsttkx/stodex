import { afterEach, describe, expect } from "bun:test"
import path from "node:path"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { eq } from "drizzle-orm"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { Session } from "@/session/session"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { Database } from "@stodex-ai/core/database/database"
import { AccountV2 } from "@stodex-ai/core/account"
import { AccountTable } from "@stodex-ai/core/account/sql"
import { Worktree } from "../../src/worktree"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(AppNodeBuilder.build(LayerNode.group([Session.node, Database.node])), httpApiLayer),
)
const testWorktreeMutations = process.platform === "win32" ? it.instance.skip : it.instance
const mcpFixture = path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")

function request(path: string, directory: string, init: RequestInit = {}) {
  return requestInDirectory(path, directory, init)
}

function createSession(input?: Session.CreateInput) {
  return Session.use.create(input)
}

function json<T>(response: HttpClientResponse.HttpClientResponse) {
  return response.json.pipe(Effect.map((value) => value as T))
}

function waitReady(input: { directory?: string; name?: string }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const on = (event: GlobalEvent) => {
      if (event.payload.type !== Worktree.Event.Ready.type) return
      if (input.directory && event.directory !== input.directory) return
      if (input.name && event.payload.properties.name !== input.name) return
      Deferred.doneUnsafe(ready, Effect.void)
    }

    GlobalBus.on("event", on)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

    return yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new Error("timed out waiting for worktree.ready")),
      }),
    )
  })
}

function insertAccount() {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(AccountTable)
        .values({
          id: AccountV2.ID.make("account-test"),
          email: "test@example.com",
          url: "https://console.example.com",
          access_token: AccountV2.AccessToken.make("access"),
          refresh_token: AccountV2.RefreshToken.make("refresh"),
          time_created: Date.now(),
          time_updated: Date.now(),
        })
        .run()
        .pipe(Effect.orDie)
      return "account-test"
    }),
    (id) =>
      Database.Service.use(({ db }) =>
        db
          .delete(AccountTable)
          .where(eq(AccountTable.id, AccountV2.ID.make(id)))
          .run()
          .pipe(Effect.orDie),
      ),
  )
}

function setSessionUpdated(session: Session.Info, updated: number) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .update(SessionTable)
      .set({ time_updated: updated })
      .where(eq(SessionTable.id, session.id))
      .run()
      .pipe(Effect.orDie)
  })
}

function withCreatedWorktree(
  directory: string,
  use: (info: Worktree.Info) => Effect.Effect<void, unknown, HttpClient.HttpClient>,
) {
  const name = "api-test"
  const headers = { "content-type": "application/json" }
  return Effect.acquireUseRelease(
    Effect.gen(function* () {
      const ready = yield* waitReady({ name }).pipe(Effect.forkScoped)
      const created = yield* request(ExperimentalPaths.worktree, directory, {
        method: "POST",
        headers,
        body: JSON.stringify({ name }),
      })

      expect(created.status).toBe(200)
      const info = yield* json<Worktree.Info>(created)
      expect(info).toMatchObject({ name, branch: "stodex/api-test" })
      yield* Fiber.join(ready)
      return info
    }),
    use,
    (info) =>
      Effect.gen(function* () {
        const removed = yield* request(ExperimentalPaths.worktree, directory, {
          method: "DELETE",
          headers,
          body: JSON.stringify({ directory: info.directory }),
        })
        if (removed.status !== 200) return yield* Effect.fail(new Error(`failed to remove worktree: ${removed.status}`))
        const ok = yield* json<boolean>(removed)
        if (!ok) return yield* Effect.fail(new Error(`failed to remove worktree ${info.directory}`))
      }),
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("experimental HttpApi", () => {
  it.instance(
    "filters empty and switch-only history before paired pagination but keeps pending and diagnostic records",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const database = yield* Database.Service
        const service = yield* Session.Service
        const sessions = yield* Effect.forEach(
          Array.from({ length: 74 }, (_, index) => index),
          (index) => service.create({ title: index === 70 ? "Deliberately named empty session" : "New session" }),
        )
        const nativeRows = sessions.slice(0, 66).map((session) => ({
          id: SessionMessage.ID.create(),
          session_id: session.id,
          seq: 1,
          type: "user" as const,
          data: { text: "Actual task " + session.id, time: { created: 1 } },
        }))
        yield* database.db.insert(SessionMessageTable).values(nativeRows).run()
        const diagnosticRows = [
          {
            id: SessionMessage.ID.create(),
            session_id: sessions[66]!.id,
            seq: 1,
            type: "system",
            data: { text: "Recorded system failure", time: { created: 1 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: sessions[69]!.id,
            seq: 1,
            type: "agent-switched",
            data: { agent: "general", time: { created: 1 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: sessions[69]!.id,
            seq: 2,
            type: "model-switched",
            data: { model: { providerID: "test", id: "test", variant: "default" }, time: { created: 2 } },
          },
        ] as const
        yield* database.db
          .insert(SessionMessageTable)
          .values([...diagnosticRows])
          .run()
        yield* service.updateMessage({
          id: MessageID.ascending(),
          sessionID: sessions[67]!.id,
          role: "user",
          agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
          time: { created: 1 },
        })
        yield* database.db
          .insert(SessionInputTable)
          .values([
            {
              id: SessionMessage.ID.create(),
              session_id: sessions[68]!.id,
              admitted_seq: 0,
              prompt: { text: "Waiting for execution" },
              delivery: "queue",
              held: true,
            },
            {
              id: SessionMessage.ID.create(),
              session_id: sessions[71]!.id,
              admitted_seq: 1,
              cancelled_seq: 2,
              prompt: { text: "Cancelled before promotion" },
              delivery: "queue",
            },
            {
              id: SessionMessage.ID.create(),
              session_id: sessions[72]!.id,
              admitted_seq: 1,
              promoted_seq: 2,
              prompt: { text: "Historical input with no remaining message" },
              delivery: "queue",
            },
          ])
          .run()
        yield* database.db.update(SessionTable).set({ time_updated: 1000 }).run()
        const base = { directory: tmp.directory, roots: "true", limit: "64", hasConversation: "true" }
        const first = yield* request(`${ExperimentalPaths.session}?${new URLSearchParams(base)}`, tmp.directory)
        expect(first.status).toBe(200)
        const page = yield* json<Session.GlobalInfo[]>(first)
        expect(page).toHaveLength(64)
        expect(first.headers["x-next-cursor"]).toBe("1000")
        expect(first.headers["x-next-cursor-id"]).toBe(page.at(-1)!.id)
        const next = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({
            ...base,
            cursor: first.headers["x-next-cursor"]!,
            cursorID: first.headers["x-next-cursor-id"]!,
          })}`,
          tmp.directory,
        )
        expect(next.status).toBe(200)
        const remainder = yield* json<Session.GlobalInfo[]>(next)
        expect(remainder).toHaveLength(5)
        expect([...page, ...remainder].find((session) => session.id === sessions[68]!.id)?.title).toBe(
          "Waiting for execution",
        )
        expect(next.headers["x-next-cursor"]).toBeUndefined()
        expect([...page, ...remainder].map((session) => session.id)).toEqual(
          sessions
            .slice(0, 69)
            .map((session) => session.id)
            .toSorted()
            .toReversed(),
        )
        const defaultList = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({
            directory: tmp.directory,
            roots: "true",
            limit: "100",
          })}`,
          tmp.directory,
        )
        const unfiltered = yield* json<Session.GlobalInfo[]>(defaultList)
        expect(unfiltered).toHaveLength(74)
        expect(unfiltered.find((session) => session.id === sessions[71]!.id)?.title).toBe("New session")
        expect(unfiltered.find((session) => session.id === sessions[72]!.id)?.title).toBe("New session")
        const search = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ ...base, search: "Actual task" })}`,
          tmp.directory,
        )
        expect(
          (yield* json<Session.GlobalInfo[]>(search)).every((session) => session.title.startsWith("Actual task")),
        ).toBe(true)
        expect(yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()).toHaveLength(74)
      }),
    { config: { formatter: false, lsp: false } },
  )
  it.instance(
    "serves read-only experimental endpoints through the default server app",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const directory = tmp.directory
        const [consoleState, consoleOrgs, toolList, toolIDs, worktrees, resources] = yield* Effect.all(
          [
            request(ExperimentalPaths.console, directory),
            request(ExperimentalPaths.consoleOrgs, directory),
            request(`${ExperimentalPaths.tool}?provider=stodex&model=gpt-5`, directory),
            request(ExperimentalPaths.toolIDs, directory),
            request(ExperimentalPaths.worktree, directory),
            request(ExperimentalPaths.resource, directory),
          ],
          { concurrency: "unbounded" },
        )

        expect(consoleState.status).toBe(200)
        expect(yield* json(consoleState)).toEqual({
          consoleManagedProviders: [],
          switchableOrgCount: 0,
        })

        expect(consoleOrgs.status).toBe(200)
        expect(yield* json(consoleOrgs)).toEqual({ orgs: [] })

        expect(toolList.status).toBe(200)
        expect(yield* json<unknown[]>(toolList)).toContainEqual(
          expect.objectContaining({
            id: "bash",
            description: expect.any(String),
            parameters: expect.any(Object),
          }),
        )

        expect(toolIDs.status).toBe(200)
        expect(yield* json(toolIDs)).toContain("bash")

        expect(worktrees.status).toBe(200)
        expect(yield* json(worktrees)).toEqual([])

        expect(resources.status).toBe(200)
        expect(yield* json(resources)).toEqual({})
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "includes connected MCP definitions and exact server ownership in the tool list",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const response = yield* request(`${ExperimentalPaths.tool}?provider=stodex&model=gpt-5`, tmp.directory)

        expect(response.status).toBe(200)
        expect(yield* json<unknown[]>(response)).toContainEqual({
          id: "context-server_current_directory",
          description: tmp.directory,
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          server: "context-server",
        })
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        mcp: {
          "context-server": {
            type: "local",
            command: [process.execPath, mcpFixture],
          },
        },
      },
    },
  )

  it.instance("returns declared worktree errors", () =>
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const response = yield* request(ExperimentalPaths.worktree, tmp.directory, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })

      expect(response.status).toBe(400)
      expect(yield* json(response)).toEqual({
        name: "WorktreeNotGitError",
        data: { message: "Worktrees are only supported for git projects" },
      })
    }),
  )

  it.instance(
    "serves Console org switch through the default server app",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const accountID = yield* insertAccount()
        const switched = yield* request(ExperimentalPaths.consoleSwitch, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountID, orgID: "org-test" }),
        })

        expect(switched.status).toBe(200)
        expect(yield* json(switched)).toBe(true)
      }),
    { config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves global session list through the default server app",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const first = yield* createSession({ title: "page-one" })
        const second = yield* createSession({ title: "page-two" })
        yield* setSessionUpdated(first, 1)
        yield* setSessionUpdated(second, 2)

        const page = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ directory: tmp.directory, limit: "1" })}`,
          tmp.directory,
        )
        expect(page.status).toBe(200)
        expect(page.headers["x-next-cursor"]).toBeTruthy()

        const body = yield* json<Session.GlobalInfo[]>(page)
        expect(body.map((session) => session.id)).toEqual([second.id])
        expect(body[0].project?.id).toBe(second.projectID)

        const next = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({
            directory: tmp.directory,
            limit: "10",
            cursor: body[0].time.updated.toString(),
          })}`,
          tmp.directory,
        )
        expect(next.status).toBe(200)
        expect((yield* json<Session.GlobalInfo[]>(next)).map((session) => session.id)).toContain(first.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "paginates equal timestamps without losing native-only sessions and preserves numeric cursors",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        // No transcript is required: both native and legacy sessions share this metadata projection.
        const sessions = yield* Effect.forEach(Array.from({ length: 65 }), (_, index) =>
          createSession({ title: `tied-history-${index}` }).pipe(
            Effect.tap((session) => setSessionUpdated(session, 1000)),
          ),
        )
        const older = yield* createSession({ title: "tied-history-older" })
        yield* setSessionUpdated(older, 999)
        const child = yield* createSession({ title: "tied-history-child", parentID: sessions[0].id })
        yield* setSessionUpdated(child, 1000)
        const archived = yield* createSession({ title: "tied-history-archived" })
        yield* Session.use.setArchived({ sessionID: archived.id, time: 1 })
        yield* setSessionUpdated(archived, 1000)
        const params = { directory: tmp.directory, roots: "true", search: "tied-history", limit: "64" }
        const first = yield* request(`${ExperimentalPaths.session}?${new URLSearchParams(params)}`, tmp.directory)
        expect(first.status).toBe(200)
        const page = yield* json<Session.GlobalInfo[]>(first)
        const expected = sessions
          .map((session) => session.id)
          .sort()
          .reverse()
        expect(page.map((session) => session.id)).toEqual(expected.slice(0, 64))
        expect(first.headers["x-next-cursor"]).toBe("1000")
        expect(first.headers["x-next-cursor-id"]).toBe(expected[63])
        expect(first.headers["access-control-expose-headers"]?.toLowerCase()).toContain("x-next-cursor-id")
        const next = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({
            ...params,
            cursor: first.headers["x-next-cursor"]!,
            cursorID: first.headers["x-next-cursor-id"]!,
          })}`,
          tmp.directory,
        )
        expect(next.status).toBe(200)
        const tail = yield* json<Session.GlobalInfo[]>(next)
        expect(tail.map((session) => session.id)).toEqual([expected[64], older.id])
        expect(new Set([...page, ...tail].map((session) => session.id)).size).toBe(66)
        expect(next.headers["x-next-cursor"]).toBeUndefined()
        expect(next.headers["x-next-cursor-id"]).toBeUndefined()
        const legacy = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ ...params, cursor: "1000" })}`,
          tmp.directory,
        )
        expect((yield* json<Session.GlobalInfo[]>(legacy)).map((session) => session.id)).toEqual([older.id])
        const inclusive = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ ...params, limit: "100", archived: "true" })}`,
          tmp.directory,
        )
        expect((yield* json<Session.GlobalInfo[]>(inclusive)).map((session) => session.id)).toContain(archived.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "lists and searches the same effective native and legacy titles without modifying stored metadata",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const native = yield* createSession()
        const named = yield* createSession({ title: "My exact custom title" })
        const attachment = yield* createSession()
        const unicode = yield* createSession()
        const legacy = yield* createSession()
        const nativeRows = [
          {
            id: SessionMessage.ID.create(),
            session_id: native.id,
            type: "user",
            seq: 0,
            data: { text: "hi", time: { created: 0 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: native.id,
            type: "synthetic",
            seq: 1,
            data: { text: "Hidden synthetic", time: { created: 1 }, sessionID: native.id },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: native.id,
            type: "user",
            seq: 2,
            data: { text: "Background task done", time: { created: 2 }, metadata: { taskNotification: true } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: native.id,
            type: "user",
            seq: 3,
            data: { text: "  hi\n\t实际任务  ", time: { created: 3 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: native.id,
            type: "user",
            seq: 4,
            data: { text: "Later prompt must not become title", time: { created: 0 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: named.id,
            type: "user",
            seq: 1,
            data: { text: "Do not replace custom name", time: { created: 1 } },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: attachment.id,
            type: "user",
            seq: 1,
            data: {
              text: "",
              files: [{ uri: "file:///plan.png", mime: "image/png", name: "方案.png" }],
              time: { created: 1 },
            },
          },
          {
            id: SessionMessage.ID.create(),
            session_id: unicode.id,
            type: "user",
            seq: 1,
            data: { text: "🧪".repeat(121) + "NotInDisplayedTitle", time: { created: 1 } },
          },
        ] as const
        yield* database.db
          .insert(SessionMessageTable)
          .values([...nativeRows])
          .run()
          .pipe(Effect.orDie)
        const message = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: legacy.id,
          agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
          time: { created: 1 },
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: message.id,
          sessionID: legacy.id,
          type: "text",
          synthetic: true,
          text: "Legacy internal notice",
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: message.id,
          sessionID: legacy.id,
          type: "text",
          ignored: true,
          text: "Ignored text",
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: message.id,
          sessionID: legacy.id,
          type: "text",
          text: "你好！",
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: message.id,
          sessionID: legacy.id,
          type: "text",
          text: "  Legacy\tactual title ",
        })
        const base = { directory: tmp.directory, roots: "true", limit: "64" }
        const listed = yield* request(`${ExperimentalPaths.session}?${new URLSearchParams(base)}`, tmp.directory)
        const rows = yield* json<Session.GlobalInfo[]>(listed)
        expect({ status: listed.status, error: Array.isArray(rows) ? undefined : rows }).toEqual({
          status: 200,
          error: undefined,
        })
        expect(rows.find((row) => row.id === native.id)?.title).toBe("hi 实际任务")
        expect(rows.find((row) => row.id === named.id)?.title).toBe("My exact custom title")
        expect(rows.find((row) => row.id === attachment.id)?.title).toBe("方案.png")
        expect(rows.find((row) => row.id === unicode.id)?.title).toBe("🧪".repeat(117) + "...")
        expect(rows.find((row) => row.id === legacy.id)?.title).toBe("Legacy actual title")
        for (const [search, expected] of [
          ["HI 实际任务", [native.id]],
          ["方案", [attachment.id]],
          ["Legacy actual", [legacy.id]],
          ["Background task", []],
          ["Hidden synthetic", []],
          ["Later prompt", []],
          ["Do not replace", []],
          ["NotInDisplayedTitle", []],
          ["Ignored text", []],
        ] as const) {
          const response = yield* request(
            `${ExperimentalPaths.session}?${new URLSearchParams({ ...base, search })}`,
            tmp.directory,
          )
          expect(response.status).toBe(200)
          expect((yield* json<Session.GlobalInfo[]>(response)).map((row) => row.id)).toEqual([...expected])
        }
        expect((yield* sessions.get(native.id)).title).toBe(native.title)
        expect((yield* sessions.get(legacy.id)).title).toBe(legacy.title)
        expect((yield* sessions.get(named.id)).title).toBe(named.title)
        yield* sessions.setTitle({ sessionID: native.id, title: "New session" })
        const manual = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ ...base, search: "New session" })}`,
          tmp.directory,
        )
        expect(manual.status).toBe(200)
        expect((yield* json<Session.GlobalInfo[]>(manual)).map((row) => [row.id, row.title])).toEqual([
          [native.id, "New session"],
        ])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance("greeting-only titles wait for a task while manual hi titles remain unchanged", () =>
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const automatic = yield* createSession({ title: "hi" })
      const manual = yield* createSession({ title: "hi" })
      yield* sessions.setTitle({ sessionID: manual.id, title: "hi" })
      yield* database.db.insert(SessionMessageTable).values([automatic, manual].map((session) => ({
        id: SessionMessage.ID.create(), session_id: session.id, type: "user" as const, seq: 1,
        data: { text: "hi", time: { created: 1 } },
      }))).run().pipe(Effect.orDie)
      const list = () => request(`${ExperimentalPaths.session}?${new URLSearchParams({ directory: tmp.directory, roots: "true" })}`, tmp.directory)
        .pipe(Effect.flatMap(json<Session.GlobalInfo[]>))
      expect((yield* list()).map((row) => row.title)).toEqual(["hi", "hi"])
      yield* database.db.insert(SessionMessageTable).values([automatic, manual].map((session) => ({
        id: SessionMessage.ID.create(), session_id: session.id, type: "user" as const, seq: 2,
        data: { text: "修复登录按钮无响应", time: { created: 2 } },
      }))).run().pipe(Effect.orDie)
      const rows = yield* list()
      expect(rows.find((row) => row.id === automatic.id)?.title).toBe("修复登录按钮无响应")
      expect(rows.find((row) => row.id === manual.id)?.title).toBe("hi")
      expect((yield* sessions.get(automatic.id)).title).toBe("hi")
    }), { config: { formatter: false, lsp: false } },
  )

  it.instance(
    "effective-title search advances across nonmatching batches with paired cursors",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const database = yield* Database.Service
        const template = yield* createSession()
        const row = yield* database.db
          .select()
          .from(SessionTable)
          .where(eq(SessionTable.id, template.id))
          .get()
          .pipe(Effect.orDie)
        if (!row) throw new Error("missing metadata fixture")
        const ids = Array.from({ length: 132 }, (_, index) =>
          SessionID.make(`ses_title_scan_${String(index).padStart(4, "0")}`),
        )
        yield* database.db
          .insert(SessionTable)
          .values(ids.map((id) => ({ ...row, id, slug: id, time_updated: 1000 })))
          .run()
          .pipe(Effect.orDie)
        yield* database.db
          .insert(SessionMessageTable)
          .values(
            ids.slice(0, 2).map((id) => ({
              id: SessionMessage.ID.create(),
              session_id: id,
              type: "user" as const,
              seq: 1,
              data: { text: "batch match " + id, time: { created: 1 } },
            })),
          )
          .run()
          .pipe(Effect.orDie)
        const base = { directory: tmp.directory, roots: "true", limit: "1", search: "batch match" }
        const first = yield* request(`${ExperimentalPaths.session}?${new URLSearchParams(base)}`, tmp.directory)
        expect({ status: first.status, error: first.status === 200 ? undefined : yield* json(first) }).toEqual({
          status: 200,
          error: undefined,
        })
        expect((yield* json<Session.GlobalInfo[]>(first)).map((item) => item.id)).toEqual([ids[1]])
        expect(first.headers["x-next-cursor"]).toBe("1000")
        expect(first.headers["x-next-cursor-id"]).toBe(ids[1])
        const next = yield* request(
          `${ExperimentalPaths.session}?${new URLSearchParams({ ...base, cursor: first.headers["x-next-cursor"]!, cursorID: first.headers["x-next-cursor-id"]! })}`,
          tmp.directory,
        )
        expect((yield* json<Session.GlobalInfo[]>(next)).map((item) => item.id)).toEqual([ids[0]])
        expect(next.headers["x-next-cursor"]).toBeUndefined()
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  testWorktreeMutations(
    "serves worktree mutations through the default server app",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        yield* withCreatedWorktree(tmp.directory, (info) =>
          Effect.gen(function* () {
            const listed = yield* request(ExperimentalPaths.worktree, tmp.directory)
            expect(listed.status).toBe(200)
            expect(yield* json(listed)).toContain(info.directory)

            const reset = yield* request(ExperimentalPaths.worktreeReset, tmp.directory, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ directory: info.directory }),
            })

            expect(reset.status).toBe(200)
            expect(yield* json(reset)).toBe(true)
          }),
        )

        const afterRemove = yield* request(ExperimentalPaths.worktree, tmp.directory)
        expect(afterRemove.status).toBe(200)
        expect(yield* json(afterRemove)).toEqual([])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
})
