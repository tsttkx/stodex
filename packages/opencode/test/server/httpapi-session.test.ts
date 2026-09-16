import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { afterEach, describe, expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Cause, Config, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { Model } from "@opencode-ai/llm"
import { OpenAIChat } from "@opencode-ai/llm/protocols/openai-chat"
import { toLLMMessages } from "@opencode-ai/core/session/runner/to-llm-message"
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { registerAdapter } from "../../src/control-plane/adapters"
import type { WorkspaceAdapter } from "../../src/control-plane/types"
import { Workspace } from "../../src/control-plane/workspace"

import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import * as HttpSessionError from "../../src/server/routes/instance/httpapi/handlers/session-errors"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { SessionPaths } from "../../src/server/routes/instance/httpapi/groups/session"
import { Session } from "@/session/session"
import { MessageID, PartID, SessionID, type SessionID as SessionIDType } from "../../src/session/schema"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { Global } from "@opencode-ai/core/global"
import { ModelV2 } from "@opencode-ai/core/model"
import { TaskStore } from "@opencode-ai/core/task-store"
import { ProviderV2 } from "@opencode-ai/core/provider"
import * as DateTime from "effect/DateTime"
import { eq } from "drizzle-orm"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, provideInstanceEffect, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { TestLLMServer, reply } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout, testEffect } from "../lib/effect"

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const noopBootstrapLayer = Layer.succeed(
  InstanceBootstrapService.Service,
  InstanceBootstrapService.Service.of({ run: Effect.void }),
)
const appLayer = AppNodeBuilder.build(
  LayerNode.group([InstanceStore.node, Project.node, Session.node, Workspace.node, Database.node, Ripgrep.node]),
  [[InstanceStore.bootstrapNode, noopBootstrapLayer]],
)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  {
    disableListenLog: true,
    disableLogger: true,
  },
)
const httpApiLayer = servedRoutes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

function pathFor(path: string, params: Record<string, string>) {
  return Object.entries(params).reduce((result, [key, value]) => result.replace(`:${key}`, value), path)
}

function createSession(input?: Session.CreateInput) {
  return Session.use.create(input)
}

function createTextMessage(sessionID: SessionIDType, text: string) {
  return Effect.gen(function* () {
    const svc = yield* Session.Service
    const info = yield* svc.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
      time: { created: Date.now() },
    })
    const part = yield* svc.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: info.id,
      type: "text",
      text,
    })
    return { info, part }
  })
}

const localAdapter = (directory: string): WorkspaceAdapter => ({
  name: "Local Test",
  description: "Create a local test workspace",
  configure: (info) => ({ ...info, name: "local-test", directory }),
  create: async () => {
    await mkdir(directory, { recursive: true })
  },
  async remove() {},
  target: () => ({ type: "local" as const, directory }),
})

const createLocalWorkspace = (input: { projectID: Project.Info["id"]; type: string; directory: string }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      registerAdapter(input.projectID, input.type, localAdapter(input.directory))
      return yield* Workspace.Service.use((svc) =>
        svc.create({
          type: input.type,
          branch: null,
          extra: null,
          projectID: input.projectID,
        }),
      )
    }),
    (info) => Workspace.use.remove(info.id).pipe(Effect.ignore),
  )

const insertLegacyAssistantMessage = (sessionID: SessionIDType, seq = 1, time = seq) =>
  Effect.gen(function* () {
    const message = SessionMessage.Assistant.make({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: "build",
      model: {
        id: ModelV2.ID.make("model"),
        providerID: ProviderV2.ID.make("provider"),
        variant: ModelV2.VariantID.make("default"),
      },
      time: { created: DateTime.makeUnsafe(time) },
      content: [],
    })
    const { db } = yield* Database.Service
    yield* db
      .insert(SessionMessageTable)
      .values([
        {
          id: message.id,
          session_id: sessionID,
          type: message.type,
          seq,
          time_created: time,
          data: {
            time: { created: time },
            agent: message.agent,
            model: message.model,
            content: message.content,
          } as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
        },
      ])
      .run()
      .pipe(Effect.orDie)
    return message
  })

const insertCorruptV2Message = (sessionID: SessionIDType, time = 1) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(SessionMessageTable)
      .values([
        {
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: "assistant",
          seq: time,
          time_created: time,
          data: {} as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
        },
      ])
      .run()
      .pipe(Effect.orDie)
  })

const setLegacySummaryDiff = (sessionID: SessionIDType) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .update(SessionTable)
      .set({
        summary_additions: 1,
        summary_deletions: 0,
        summary_files: 1,
        summary_diffs: [{ additions: 1, deletions: 0 }],
      })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
  })

const getWorkspaceID = (sessionID: SessionIDType) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* db
      .select({ workspaceID: SessionTable.workspace_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie)
  })

const clearSessionPath = (sessionID: SessionIDType) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.update(SessionTable).set({ path: null }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
  })

function request(path: string, init?: RequestInit) {
  const url = new URL(path, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
  )
}

function json<T>(response: HttpClientResponse.HttpClientResponse) {
  if (response.status !== 200) return response.text.pipe(Effect.flatMap((text) => Effect.die(new Error(text))))
  return response.json.pipe(Effect.map((value) => value as T))
}

function responseJson(response: HttpClientResponse.HttpClientResponse) {
  return response.json
}

function requestJson<T>(path: string, init?: RequestInit) {
  return request(path, init).pipe(Effect.flatMap(json<T>))
}

function waitForCompletedAssistant(sessionID: SessionIDType, headers: Record<string, string>) {
  return pollWithTimeout(
    requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${sessionID}/message`, { headers }).pipe(
      Effect.map(({ data }) =>
        data.find((message) => message.type === "assistant" && message.time.completed !== undefined),
      ),
    ),
    "V2 assistant response did not complete",
    "10 seconds",
  )
}

function writeV2TestProviderConfig(directory: string, url: string, options?: { autoMemoryEnabled?: boolean }) {
  return Effect.promise(() =>
    Bun.write(
      path.join(directory, "stodex.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        formatter: false,
        lsp: false,
        autoMemoryEnabled: options?.autoMemoryEnabled,
        providers: {
          test: {
            name: "Test",
            api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url, settings: {} },
            request: { body: { apiKey: "test-key" } },
            models: {
              "test-model": {
                api: { id: "test-model" },
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                limit: { context: 100_000, output: 10_000 },
              },
            },
          },
        },
      }),
    ),
  ).pipe(Effect.asVoid)
}

afterEach(async () => {
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

describe("session HttpApi", () => {
  it.instance("recent activity shows first user prompts and excludes empty and internal sessions", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const older = yield* createSession({ title: "Generated title" })
      const first = yield* createTextMessage(older.id, "First real message\nMore detail")
      yield* createTextMessage(older.id, "Later message")
      const second = yield* createSession({ title: "Another generated title" })
      const hidden = yield* createTextMessage(second.id, "Internal context")
      yield* sessions.updatePart({ ...hidden.part, synthetic: true })
      const ignored = yield* createTextMessage(second.id, "Ignored context")
      yield* sessions.updatePart({ ...ignored.part, ignored: true })
      yield* createTextMessage(second.id, "Second conversation")
      const third = yield* createSession({ title: "Start a new conversation" })
      yield* createTextMessage(third.id, "Third conversation")
      yield* createSession({ title: "Empty conversation" })
      const child = yield* createSession({ parentID: third.id, title: "session_memory" })
      yield* createTextMessage(child.id, "Private memory maintenance")
      const dream = yield* createSession({ metadata: { memoryInternal: "dream" } })
      yield* createTextMessage(dream.id, "Dream consolidation")
      const archived = yield* createSession({ title: "Archived" })
      yield* createTextMessage(archived.id, "Archived prompt")
      yield* sessions.setArchived({ sessionID: archived.id, time: Date.now() })
      for (const [index, item] of [older, second, third].entries()) {
        yield* database.db.update(SessionTable).set({ time_updated: 100 + index })
          .where(eq(SessionTable.id, item.id)).pipe(Effect.orDie)
      }
      const direct = yield* sessions.recentActivity()
      const result = yield* requestJson<(typeof Session.RecentActivity.Type)[]>(SessionPaths.recentActivity, {
        headers: { "x-opencode-directory": test.directory },
      })
      expect(result).toEqual([
        { sessionID: third.id, prompt: "Third conversation" },
        { sessionID: second.id, prompt: "Second conversation" },
        { sessionID: older.id, prompt: first.part.text },
      ])
      expect(result).toEqual(direct)
    }),
  )

  it.instance("recent activity reconciles mixed V2 history without loading large transcripts", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const database = yield* Database.Service
      const mixed = yield* createSession({ title: "Mixed" })
      const first = yield* createTextMessage(mixed.id, "Original legacy prompt")
      const notice = { text: "/summary", sessionID: mixed.id, time: { created: first.info.time.created + 1 } }
      yield* database.db.insert(SessionMessageTable).values({
        id: SessionMessage.ID.create(), session_id: mixed.id, type: "synthetic", seq: 1,
        time_created: first.info.time.created + 1,
        data: notice,
      }).pipe(Effect.orDie)
      expect((yield* requestJson<(typeof Session.RecentActivity.Type)[]>(SessionPaths.recentActivity, {
        headers: { "x-opencode-directory": test.directory },
      }))[0]?.prompt).toBe("Original legacy prompt")
      const canonical = { text: "Canonical first prompt", time: { created: first.info.time.created } }
      yield* database.db.insert(SessionMessageTable).values({
        id: SessionMessage.ID.make(first.info.id), session_id: mixed.id, type: "user", seq: 2,
        time_created: first.info.time.created,
        data: canonical,
      }).pipe(Effect.orDie)
      const large = yield* createSession({ title: "Large", metadata: { forkTranscript: { messages: ["x".repeat(1_000_000)] } } })
      const longPrompt = { text: "Large first prompt " + "x".repeat(1_000_000), time: { created: 1 } }
      yield* database.db.insert(SessionMessageTable).values({
        id: SessionMessage.ID.create(), session_id: large.id, type: "user", seq: 1,
        data: longPrompt,
      }).pipe(Effect.orDie)
      const result = yield* requestJson<(typeof Session.RecentActivity.Type)[]>(SessionPaths.recentActivity, {
        headers: { "x-opencode-directory": test.directory },
      })
      expect(result.find((row) => row.sessionID === mixed.id)?.prompt).toBe("Canonical first prompt")
      expect(result.find((row) => row.sessionID === large.id)?.prompt).toHaveLength(256)
      expect(JSON.stringify(result).length).toBeLessThan(1_000)
      const other = yield* tmpdirScoped({ git: true })
      expect(yield* requestJson(SessionPaths.recentActivity, { headers: { "x-opencode-directory": other } })).toEqual([])
    }),
  )

  it.instance("forwards lightweight session listing and keeps full reads authoritative", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const metadata = { claudeTag: "keep", permissionMode: "auto", forkTranscript: { messages: ["history".repeat(50_000)] } }
      const created = yield* createSession({ title: "fork metadata", metadata })
      const headers = { "x-opencode-directory": test.directory }
      const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?includeForkTranscript=false`, { headers })
      expect(listed.find((session) => session.id === created.id)?.metadata).toEqual({ claudeTag: "keep", permissionMode: "auto" })
      expect(JSON.stringify(listed).length).toBeLessThan(2_000)
      const full = yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: created.id }), { headers })
      expect(full.metadata).toEqual(metadata)
      const unabridged = yield* requestJson<Session.Info[]>(SessionPaths.list, { headers })
      expect(unabridged.find((session) => session.id === created.id)?.metadata).toEqual(metadata)
    }),
  )

  it.effect("maps busy sessions to public session busy errors", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.descending()
      const exit = yield* HttpSessionError.mapBusy(Effect.fail(new Session.BusyError({ sessionID }))).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "SessionBusyError",
          sessionID,
          message: `Session is busy: ${sessionID}`,
        })
      }
    }),
  )

  it.instance(
    "returns declared not found errors for read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const missingSession = SessionID.descending()
        const missingSessionBody = {
          name: "NotFoundError",
          data: { message: `Session not found: ${missingSession}` },
        }

        const get = yield* request(pathFor(SessionPaths.get, { sessionID: missingSession }), { headers })
        expect(get.status).toBe(404)
        expect(yield* responseJson(get)).toEqual(missingSessionBody)

        const children = yield* request(pathFor(SessionPaths.children, { sessionID: missingSession }), { headers })
        expect(children.status).toBe(404)
        expect(yield* responseJson(children)).toEqual(missingSessionBody)

        const todo = yield* request(pathFor(SessionPaths.todo, { sessionID: missingSession }), { headers })
        expect(todo.status).toBe(404)
        expect(yield* responseJson(todo)).toEqual(missingSessionBody)

        const messages = yield* request(pathFor(SessionPaths.messages, { sessionID: missingSession }), { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(missingSessionBody)

        const remove = yield* request(pathFor(SessionPaths.remove, { sessionID: missingSession }), {
          headers,
          method: "DELETE",
        })
        expect(remove.status).toBe(404)
        expect(yield* responseJson(remove)).toEqual(missingSessionBody)

        const prompt = yield* request(pathFor(SessionPaths.prompt, { sessionID: missingSession }), {
          headers: { ...headers, "content-type": "application/json" },
          method: "POST",
          body: JSON.stringify({ agent: "build", noReply: true, parts: [{ type: "text", text: "hello" }] }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(missingSessionBody)

        const abort = yield* request(pathFor(SessionPaths.abort, { sessionID: missingSession }), {
          headers,
          method: "POST",
        })
        expect(abort.status).toBe(200)
        expect(yield* responseJson(abort)).toBe(true)

        const session = yield* createSession({ title: "missing message" })
        const missingMessage = MessageID.ascending()
        const message = yield* request(
          pathFor(SessionPaths.message, { sessionID: session.id, messageID: missingMessage }),
          { headers },
        )
        expect(message.status).toBe(404)
        expect(yield* responseJson(message)).toEqual({
          name: "NotFoundError",
          data: { message: `Message not found: ${missingMessage}` },
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const parent = yield* createSession({ title: "parent" })
        const child = yield* createSession({ title: "child", parentID: parent.id })
        const message = yield* createTextMessage(parent.id, "hello")
        yield* createTextMessage(parent.id, "world")

        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true`, { headers })
        expect(listed.map((item) => item.id)).toContain(parent.id)
        expect(Object.hasOwn(listed[0]!, "parentID")).toBe(false)

        expect(yield* requestJson<Record<string, unknown>>(SessionPaths.status, { headers })).toEqual({})

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: parent.id }), { headers }),
        ).toMatchObject({ id: parent.id, title: "parent" })

        expect(
          (yield* requestJson<Session.Info[]>(pathFor(SessionPaths.children, { sessionID: parent.id }), {
            headers,
          })).map((item) => item.id),
        ).toEqual([child.id])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.todo, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.diff, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        const messages = yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1`, {
          headers,
        })
        const messagePage = yield* json<SessionV1.WithParts[]>(messages)
        const nextCursor = messages.headers["x-next-cursor"]
        expect(nextCursor).toBeTruthy()
        expect(messagePage[0]?.parts[0]).toMatchObject({ type: "text" })

        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?before=${nextCursor}`, {
            headers,
          })).status,
        ).toBe(400)
        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1&before=invalid`, {
            headers,
          })).status,
        ).toBe(400)

        expect(
          yield* requestJson<SessionV1.WithParts>(
            pathFor(SessionPaths.message, { sessionID: parent.id, messageID: message.info.id }),
            { headers },
          ),
        ).toMatchObject({ info: { id: message.info.id } })

        yield* insertLegacyAssistantMessage(parent.id)

        expect(
          (yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${parent.id}/message`, {
            headers,
          })).data,
        ).toMatchObject([{ type: "assistant" }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.live("uses the persisted session directory for prompt requests", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.text("ok", { usage: { input: 1, output: 1 } })

      const config = testProviderConfig(llm.url)
      const sessionDirectory = yield* tmpdirScoped({ git: true, config })
      const requestDirectory = yield* tmpdirScoped({ git: true, config })
      const session = yield* createSession({ title: "directory regression" }).pipe(
        provideInstanceEffect(sessionDirectory),
      )

      const response = yield* request(
        `${pathFor(SessionPaths.prompt, { sessionID: session.id })}?directory=${encodeURIComponent(requestDirectory)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            agent: "build",
            model: { providerID: "test", modelID: "test-model" },
            parts: [{ type: "text", text: "which directory?" }],
          }),
        },
      )

      expect(response.status).toBe(200)
      yield* responseJson(response)

      const messages = yield* Session.use
        .messages({ sessionID: session.id })
        .pipe(provideInstanceEffect(sessionDirectory), Effect.orDie)
      const assistant = messages.find((message) => message.info.role === "assistant")
      expect(assistant?.info.role === "assistant" ? assistant.info.path : undefined).toEqual({
        cwd: sessionDirectory,
        root: sessionDirectory,
      })
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
  )

  it.live(
    "answers side questions through an isolated one-turn fork without changing the transcript",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* llm.textMatch((hit) => JSON.stringify(hit.body).includes("main question"), "main answer", {
          usage: { input: 1, output: 1 },
        })
        yield* llm.textMatch(
          (hit) => JSON.stringify(hit.body).includes("This is a side question from the user"),
          "side answer",
          { usage: { input: 1, output: 1 } },
        )

        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url)
        const session = yield* createSession({
          title: "side question",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        }).pipe(provideInstanceEffect(directory))
        const headers = { "content-type": "application/json", "x-opencode-directory": directory }
        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: { text: "main question" } }),
        })
        expect(prompt.status).toBe(200)
        yield* responseJson(prompt)
        yield* waitForCompletedAssistant(session.id, headers)

        const before = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
          headers,
        })
        const side = yield* requestJson<string>(pathFor(SessionPaths.sideQuestion, { sessionID: session.id }), {
          method: "POST",
          headers,
          body: JSON.stringify({ question: "quick question", maxOutputTokens: 8192 }),
        })
        expect(side).toBe("side answer")
        const after = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
          headers,
        })
        expect(after).toEqual(before)
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    30_000,
  )

  it.instance(
    "returns v2 public request errors for cursor and workspace query failures",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "v2 cursor" })
        const firstMessage = yield* insertLegacyAssistantMessage(session.id, 1, 2)
        const secondMessage = yield* insertLegacyAssistantMessage(session.id, 2, 1)

        const sessionPage = yield* request(
          `/api/session?${new URLSearchParams({
            limit: "1",
            order: "asc",
            directory: test.directory,
            search: "v2",
          })}`,
          { headers },
        )
        const sessionCursor = (yield* json<{ data: Session.Info[]; cursor: { next?: string } }>(sessionPage)).cursor
          .next
        expect(sessionCursor).toBeTruthy()
        expect(JSON.parse(Buffer.from(sessionCursor!, "base64url").toString("utf8"))).toMatchObject({
          order: "asc",
          directory: test.directory,
          search: "v2",
          anchor: { id: session.id, direction: "next" },
        })

        const sessionNextPage = yield* request(`/api/session?cursor=${sessionCursor}`, { headers })
        expect(sessionNextPage.status).toBe(200)

        const invalidSessionCursor = yield* request(`/api/session?cursor=invalid`, { headers })
        expect(invalidSessionCursor.status).toBe(400)
        expect(yield* responseJson(invalidSessionCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })

        const invalidWorkspace = yield* request(`/api/session?workspace=bad`, { headers })
        expect(invalidWorkspace.status).toBe(400)
        expect(yield* responseJson(invalidWorkspace)).toMatchObject({
          _tag: "InvalidRequestError",
          kind: "Query",
        })

        const messagePage = yield* request(`/api/session/${session.id}/message?limit=1`, { headers })
        const messageBody = yield* json<{ data: SessionMessage.Message[]; cursor: { next?: string } }>(messagePage)
        const messageCursor = messageBody.cursor.next
        expect(messageCursor).toBeTruthy()
        expect(messageBody.data.map((message) => message.id)).toEqual([secondMessage.id])
        expect(JSON.parse(Buffer.from(messageCursor!, "base64url").toString("utf8"))).toEqual({
          id: secondMessage.id,
          order: "desc",
          direction: "next",
        })

        const nextMessagePage = yield* request(`/api/session/${session.id}/message?cursor=${messageCursor}`, {
          headers,
        })
        expect(
          (yield* json<{ data: SessionMessage.Message[] }>(nextMessagePage)).data.map((message) => message.id),
        ).toEqual([firstMessage.id])

        const legacyMessageCursor = Buffer.from(
          JSON.stringify({ id: secondMessage.id, time: 1, order: "desc", direction: "next" }),
        ).toString("base64url")
        const legacyMessagePage = yield* request(`/api/session/${session.id}/message?cursor=${legacyMessageCursor}`, {
          headers,
        })
        expect(
          (yield* json<{ data: SessionMessage.Message[] }>(legacyMessagePage)).data.map((message) => message.id),
        ).toEqual([firstMessage.id])

        const messageCursorWithOrder = yield* request(
          `/api/session/${session.id}/message?cursor=${messageCursor}&order=asc`,
          { headers },
        )
        expect(messageCursorWithOrder.status).toBe(400)
        expect(yield* responseJson(messageCursorWithOrder)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order",
        })

        const invalidMessageCursor = yield* request(`/api/session/${session.id}/message?cursor=invalid`, { headers })
        expect(invalidMessageCursor.status).toBe(400)
        expect(yield* responseJson(invalidMessageCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public not found errors for missing sessions",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const missing = SessionID.descending()
        const expected = {
          _tag: "SessionNotFoundError",
          sessionID: missing,
          message: `Session not found: ${missing}`,
        }

        const messages = yield* request(`/api/session/${missing}/message`, { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(expected)

        const context = yield* request(`/api/session/${missing}/context`, { headers })
        expect(context.status).toBe(404)
        expect(yield* responseJson(context)).toEqual(expected)

        const contextRequest = yield* request(`/api/session/${missing}/context/request`, { headers })
        expect(contextRequest.status).toBe(404)
        expect(yield* responseJson(contextRequest)).toEqual(expected)

        const compact = yield* request(`/api/session/${missing}/compact`, { method: "POST", headers })
        expect(compact.status).toBe(404)
        expect(yield* responseJson(compact)).toEqual(expected)

        const resume = yield* request(`/api/session/${missing}/resume`, { method: "POST", headers })
        expect(resume.status).toBe(404)
        expect(yield* responseJson(resume)).toEqual(expected)

        const wait = yield* request(`/api/session/${missing}/wait`, { method: "POST", headers })
        expect(wait.status).toBe(404)
        expect(yield* responseJson(wait)).toEqual(expected)

        const prompt = yield* request(`/api/session/${missing}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: { text: "hello" } }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(expected)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.live(
    "admits a v2 prompt without execution and runs it only through resume",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* llm.text("resumed assistant response")
        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url)
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        const session = yield* createSession({
          title: "explicit v2 resume",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        }).pipe(provideInstanceEffect(directory))

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: "msg_resume_admitted",
            prompt: { text: "run after explicit resume" },
            resume: false,
          }),
        })
        expect(prompt.status).toBe(200)
        expect(yield* llm.calls).toBe(0)
        expect(
          yield* requestJson<{ data: null }>(`/api/session/${session.id}/context/request`, { headers }),
        ).toEqual({ data: null })
        expect(
          (yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
            headers,
          })).data,
        ).toHaveLength(0)

        const resume = yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers })
        expect(resume.status).toBe(204)
        expect(yield* llm.calls).toBe(1)
        const contextRequest = yield* requestJson<{
          data: {
            model: { providerID: string; modelID: string; context: number; output: number }
            system: string[]
            messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>
          }
        }>(`/api/session/${session.id}/context/request`, { headers })
        expect(contextRequest.data.model).toEqual({
          providerID: "test",
          modelID: "test-model",
          context: 100_000,
          output: 10_000,
        })
        expect(contextRequest.data.messages).toEqual(
          expect.arrayContaining([
            {
              role: "user",
              content: [{ type: "text", text: "run after explicit resume" }],
            },
          ]),
        )
        expect(yield* waitForCompletedAssistant(session.id, headers)).toMatchObject({
          type: "assistant",
          content: [{ type: "text", text: "resumed assistant response" }],
        })
        expect(
          (yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
            headers,
          })).data,
        ).toMatchObject([
          { type: "assistant", content: [{ type: "text", text: "resumed assistant response" }] },
          { id: "msg_resume_admitted", type: "user", text: "run after explicit resume" },
        ])
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 20_000 },
  )

  it.instance(
    "persists skill modes through the public API without restarting the location",
    () => Effect.gen(function* () {
      const test = yield* TestInstance
      const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
      const file = path.join(test.directory, ".stodex", "skills", "docx", "SKILL.md")
      yield* Effect.promise(async () => {
        await mkdir(path.dirname(file), { recursive: true })
        await Bun.write(file, "---\nname: docx\ndescription: Word documents\n---\nDocument instructions")
      })
      const list = () => requestJson<{ data: Array<{ name: string; mode?: string }> }>("/api/skill", { headers })
      expect((yield* list()).data.some((skill) => skill.name === "docx")).toBe(true)
      for (const mode of ["name-only", "user-only", "off", "on"]) {
        const changed = yield* requestJson<{ data: Array<{ name: string; mode?: string }> }>("/api/skill/mode", {
          method: "PATCH", headers, body: JSON.stringify({ name: "docx", mode }),
        })
        expect(changed.data.find((skill) => skill.name === "docx")?.mode).toBe(mode)
        expect((yield* list()).data.find((skill) => skill.name === "docx")?.mode).toBe(mode)
        const commands = yield* requestJson<Array<{ name: string }>>("/command", { headers })
        expect(commands.some((command) => command.name === "docx")).toBe(mode !== "off")
      }
      expect(yield* Effect.promise(() => Bun.file(path.join(test.directory, ".stodex", "skill-settings.json")).json())).toMatchObject({ docx: "on" })
      const invalid = yield* request("/api/skill/mode", { method: "PATCH", headers, body: JSON.stringify({ name: "docx", mode: "invalid" }) })
      expect(invalid.status).toBe(400)
      const missing = yield* request("/api/skill/mode", { method: "PATCH", headers, body: JSON.stringify({ name: "missing", mode: "off" }) })
      expect(missing.status).toBe(400)
    }),
    { git: true, config: { formatter: false, lsp: false } },
    { timeout: 30000 },
  )

  it.instance(
    "serves persisted TaskCreate tasks separately from legacy todos",
    () => Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* TaskStore.Service
      const session = yield* createSession({ title: "persisted native tasks" })
      const listID = TaskStore.listID(session.id)
      yield* Effect.addFinalizer(() => store.removeList(listID))
      const first = yield* store.create({ listID, subject: "查看本文件夹内容", description: "查看目录", status: "completed", blocks: [], blockedBy: [] })
      const second = yield* store.create({ listID, subject: "查看本文件夹全部内容", description: "查看全部目录", status: "completed", blocks: [], blockedBy: [] })
      const headers = { "x-opencode-directory": test.directory }
      const load = requestJson<{ listID: string; tasks: TaskStore.Info[] }>(`/api/session/${session.id}/task`, { headers })
      expect(yield* load).toMatchObject({ listID, tasks: [
        { id: first.id, subject: first.subject, status: "completed" },
        { id: second.id, subject: second.subject, status: "completed" },
      ] })
      yield* store.update({ listID, taskID: second.id, updates: { status: "in_progress", owner: "worker", activeForm: "正在检查" } })
      yield* store.block({ listID, from: first.id, to: second.id })
      expect((yield* load).tasks[1]).toMatchObject({ status: "in_progress", owner: "worker", activeForm: "正在检查", blockedBy: [first.id] })
      yield* store.remove({ listID, taskID: first.id })
      expect((yield* load).tasks).toMatchObject([{ id: second.id, blockedBy: [] }])
      const clear = (target: string) => requestJson<boolean>(`/api/session/${session.id}/task/clear-completed`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ listID: target }),
      })
      expect(yield* clear(listID)).toBe(false)
      yield* store.update({ listID, taskID: second.id, updates: { status: "completed" } })
      expect(yield* clear("wrong-list")).toBe(false)
      expect((yield* load).tasks).toHaveLength(1)
      expect(yield* clear(listID)).toBe(true)
      expect((yield* load).tasks).toEqual([])
      expect(yield* clear(listID)).toBe(false)
      expect((yield* store.create({ listID, subject: "New work", description: "Next list", status: "pending", blocks: [], blockedBy: [] })).id).toBe("3")
      const missing = yield* request("/api/session/ses_missing_task_list/task", { headers })
      expect(missing.status).toBe(404)
    }).pipe(Effect.provide(AppNodeBuilder.build(TaskStore.node))),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.live(
    "interrupts the running provider retry through the public v2 HttpApi",
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.error(503, { error: { message: "Provider busy" } })
      yield* llm.text("This retry must not run")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url)
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      const session = yield* createSession({
        title: "interrupt retry", agent: "build",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      }).pipe(provideInstanceEffect(directory))
      const admitted = yield* request(`/api/session/${session.id}/prompt`, {
        method: "POST", headers,
        body: JSON.stringify({ id: "msg_interrupt_retry", prompt: { text: "Retry interrupt regression" }, resume: false }),
      })
      expect(admitted.status).toBe(200)
      const running = yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers }).pipe(Effect.forkChild)
      yield* llm.wait(1).pipe(Effect.timeout("10 seconds"))
      const shells = yield* request(`/api/session/${session.id}/shell`, { headers }).pipe(Effect.timeout("2 seconds"))
      expect(shells.status).toBe(200)
      const messages = yield* request(`/api/session/${session.id}/message?limit=100`, { headers }).pipe(Effect.timeout("2 seconds"))
      expect(messages.status).toBe(200)
      const interrupted = yield* request(`/api/session/${session.id}/interrupt`, { method: "POST", headers }).pipe(
        Effect.timeout("2 seconds"),
      )
      expect(interrupted.status).toBe(204)
      yield* Fiber.await(running)
      const status = yield* requestJson<Record<string, { type: string }>>("/session/status", { headers })
      expect(status[session.id]?.type ?? "idle").toBe("idle")
      expect(yield* llm.pending).toBe(1)
      // Let the original backoff deadline pass to detect an orphan retry fiber.
      yield* Effect.sleep("1 second")
      expect(yield* llm.pending).toBe(1)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  for (const blocked of [false, true])
    it.live(`classifies ordinary child Bash in inherited auto mode (${blocked ? "deny" : "allow"})`, () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.tool("task", { description: "Check project", prompt: "Print permission-check", subagent_type: "general" })
      yield* llm.tool("bash", { command: "echo permission-check", description: "Check auto inheritance" })
      yield* llm.tool("classify_result", { thinking: "Test classification", shouldBlock: blocked, reason: "Test decision" })
      yield* llm.text("CHILD_DONE")
      yield* llm.text("PARENT_DONE")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      const session = yield* createSession({
        title: "child auto classification", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        metadata: { permissionMode: "auto" },
        permission: [
          { permission: "task", pattern: "*", action: "allow" },
          { permission: "bash", pattern: "*", action: "ask", origin: "mode" },
        ],
      }).pipe(provideInstanceEffect(directory))
      const admitted = yield* request(`/api/session/${session.id}/prompt`, {
        method: "POST", headers, body: JSON.stringify({ prompt: { text: "Have an Agent print permission-check" }, resume: false }),
      })
      expect(admitted.status).toBe(200)
      const completed = yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers }).pipe(Effect.timeout("30 seconds"))
      expect(completed.status).toBe(204)
      expect(yield* llm.calls).toBe(5)
      const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
      expect(children).toHaveLength(1)
      const child = children[0]!
      expect(child.metadata?.permissionMode).toBe("auto")
      const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${child.id}/message`, { headers })
      const command = messages.data.flatMap(message => message.type === "assistant" ? message.content : []).find(part => part.type === "tool" && part.name === "bash")
      expect(command?.type === "tool" ? command.state.status : undefined).toBe(blocked ? "error" : "completed")
      expect(JSON.stringify(command)).toContain(blocked ? "denied" : "permission-check")
      const permissions = yield* requestJson<{ data: unknown[] }>(`/api/session/${child.id}/permission`, { headers })
      expect(permissions.data).toEqual([])
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 60_000 })

  it.live("keeps history reads and interruption responsive while a child awaits explicit permission", () => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    yield* llm.tool("task", { description: "Check project", prompt: "Run the requested project check", subagent_type: "general" })
    yield* llm.tool("bash", { command: "echo permission-check", description: "Explicit permission check" })
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
    const session = yield* createSession({
      title: "child permission interruption", agent: "general",
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      metadata: { permissionMode: "auto" },
      permission: [
        { permission: "task", pattern: "*", action: "allow" },
        { permission: "bash", pattern: "*", action: "ask" },
      ],
    }).pipe(provideInstanceEffect(directory))
    const admitted = yield* request(`/api/session/${session.id}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ prompt: { text: "Check the project with an Agent" }, resume: false }),
    })
    expect(admitted.status).toBe(200)
    const running = yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers }).pipe(Effect.forkChild)
    yield* llm.wait(2).pipe(Effect.timeout("30 seconds"))
    const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
    expect(children).toHaveLength(1)
    const child = children[0]!
    expect(child.metadata?.permissionMode).toBe("auto")
    yield* pollWithTimeout(
      requestJson<{ data: Array<{ action: string }> }>(`/api/session/${child.id}/permission`, { headers }).pipe(
        Effect.map(body => body.data.find(item => item.action === "bash")),
      ),
      "Child did not request explicit Bash approval",
      "10 seconds",
    )
    // An explicit ask must remain pending even though the child inherited auto.
    expect(yield* llm.calls).toBe(2)
    for (const id of [session.id, child.id]) {
      const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${id}/message`, { headers }).pipe(Effect.timeout("2 seconds"))
      expect(messages.data.length).toBeGreaterThan(0)
      const shells = yield* requestJson<{ data: unknown[] }>(`/api/session/${id}/shell`, { headers }).pipe(Effect.timeout("2 seconds"))
      expect(shells.data).toEqual([])
    }
    const interrupted = yield* request(`/api/session/${session.id}/interrupt`, { method: "POST", headers }).pipe(
      Effect.timeout("2 seconds"), Effect.mapError(error => new Error("Child permission interrupt request failed", { cause: error })),
    )
    expect(interrupted.status).toBe(204)
    yield* Fiber.await(running).pipe(
      Effect.timeout("2 seconds"), Effect.mapError(error => new Error("Interrupted parent did not settle", { cause: error })),
    )
    const pending = yield* requestJson<{ data: unknown[] }>(`/api/session/${child.id}/permission`, { headers })
    expect(pending.data).toEqual([])
    const status = yield* requestJson<Record<string, { type: string }>>("/session/status", { headers })
    expect(status[session.id]?.type ?? "idle").toBe("idle")
    expect(status[child.id]?.type ?? "idle").toBe("idle")
    expect(yield* llm.calls).toBe(2)
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 60_000 })

  it.live("lists, reads and stops the real V2 background Shell through the public HttpApi", () => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const command = process.platform === "win32"
      ? "[Console]::WriteLine('shell-ready'); while ($true) { Start-Sleep -Seconds 1 }"
      : "printf 'shell-ready\\n'; while true; do sleep 1; done"
    yield* llm.tool("bash", { command, description: "Shell UI integration", run_in_background: true })
    yield* llm.text("shell started")
    yield* llm.text("shell stopped")
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url)
    const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
    const session = yield* createSession({
      title: "background shell UI", agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    }).pipe(provideInstanceEffect(directory))
    const root = `/api/session/${session.id}/shell`
    expect((yield* requestJson<{ data: unknown[] }>(root, { headers })).data).toEqual([])
    const prompt = yield* request(`/api/session/${session.id}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ prompt: { text: "Start the background shell" } }),
    })
    expect(prompt.status).toBe(200)
    // Cold provider/system-context startup is separate from the Shell UI deadline.
    yield* llm.wait(1).pipe(Effect.timeout("60 seconds"))
    const job = yield* pollWithTimeout(
      Effect.gen(function* () {
        const body = yield* requestJson<{ data: Array<{ id: string; status: string; command: string }> }>(root, { headers })
        const task = body.data.find((task) => task.status === "running")
        if (task) return task
        const permissions = yield* requestJson<{ data: Array<{ id: string; metadata?: Record<string, unknown> }> }>(`/api/session/${session.id}/permission`, { headers })
        for (const permission of permissions.data) {
          expect(permission.metadata).not.toHaveProperty("hookPermissionDecisionReason")
          const granted = yield* request(`/api/session/${session.id}/permission/${permission.id}/reply`, {
            method: "POST", headers, body: JSON.stringify({ reply: "once" }),
          })
          expect(granted.status).toBe(204)
        }
      }), "Background Shell was not visible to the UI", "25 seconds",
    ).pipe(Effect.tapError(() => Effect.gen(function* () {
      yield* Effect.logError("Shell integration diagnostic", {
        calls: yield* llm.calls,
        tasks: yield* requestJson(root, { headers }),
        history: yield* requestJson(`/api/session/${session.id}/history`, { headers }),
      })
    })))
    yield* Effect.addFinalizer(() => request(`${root}/${job.id}/stop`, { method: "POST", headers }).pipe(Effect.ignore))
    expect(job.command).toBe(command)
    yield* pollWithTimeout(
      requestJson<{ content: string }>(`${root}/${job.id}/output`, { headers }).pipe(
        Effect.map((body) => body.content.includes("shell-ready") ? true : undefined),
      ), "Shell output did not reach the detail", "30 seconds",
    ).pipe(Effect.tapError(() => Effect.gen(function* () {
      const history = yield* requestJson<{ data: Array<{ content?: Array<{ state?: { structured?: { outputFile?: string } } }> }> }>(`/api/session/${session.id}/message`, { headers })
      const filepath = history.data.flatMap((message) => message.content ?? []).find((part) => part.state?.structured?.outputFile)?.state?.structured?.outputFile
      const physical = filepath ? yield* Effect.promise(async () => {
        const file = Bun.file(filepath)
        return await file.exists() ? { bytes: file.size, content: await file.slice(0, 1024).text() } : "missing"
      }) : "no output path"
      yield* Effect.logError("Shell output diagnostic", {
        tasks: yield* requestJson(root, { headers }),
        output: yield* requestJson(`${root}/${job.id}/output`, { headers }),
        physical,
        history,
      })
    })))
    expect(yield* requestJson(`${root}/${job.id}/stop`, { method: "POST", headers })).toMatchObject({ data: { id: job.id, status: "killed" } })
    expect(yield* requestJson(root, { headers })).toMatchObject({ data: [{ id: job.id, status: "killed" }] })
    expect((yield* request("/api/session/ses_missing_shell_owner/shell", { headers })).status).toBe(404)
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 120_000 })

  it.live(
    "propagates v2 resume model failures through the public HttpApi",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url)
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        const session = yield* createSession({
          title: "failing v2 resume",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("missing-model") },
        }).pipe(provideInstanceEffect(directory))
        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: { text: "fail model resolution" }, resume: false }),
        })
        expect(prompt.status).toBe(200)

        const resume = yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers })
        expect(resume.status).toBe(503)
        expect(yield* responseJson(resume)).toMatchObject({
          _tag: "ServiceUnavailableError",
          service: "session.resume",
        })
        expect(yield* llm.calls).toBe(0)
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 20_000 },
  )

  for (const subtask of [false, true])
    for (const interactive of [false, true])
    it.live(
      `executes ${subtask ? "subagent" : "ordinary"} slash commands through V2 (interactive=${interactive})`,
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLMServer
          if (subtask) yield* llm.text("COMMAND_CHILD_DONE")
          yield* llm.text("COMMAND_V2_DONE")
          const directory = yield* tmpdirScoped({ git: true })
          yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
          yield* Effect.promise(async () => {
            const file = Bun.file(path.join(directory, "stodex.json"))
            const config = await file.json()
            config.providers.test.models["test-model"].variants = [{ id: "high" }]
            config.providers.test.models["child-model"] = {
              ...config.providers.test.models["test-model"],
              api: { id: "child-model" },
            }
            await Bun.write(
              file,
              JSON.stringify({
                ...config,
                command: {
                  audit: {
                    template: "Audit $1 then $2",
                    agent: "general",
                    subtask,
                    ...(subtask ? { model: "test/child-model" } : {}),
                  },
                },
              }),
            )
          })
          const session = yield* createSession({
            title: "V2 command",
            agent: "general",
            model: {
              providerID: ProviderV2.ID.make("test"),
              id: ModelV2.ID.make("test-model"),
              variant: ModelV2.VariantID.make("high"),
            },
            permission: [{ permission: "task", pattern: "*", action: "allow" }],
          }).pipe(provideInstanceEffect(directory))
          const headers = { "x-opencode-directory": directory, "content-type": "application/json", ...(interactive ? { "x-stodex-interactive": "true" } : {}) }
          const result = yield* request(`/session/${session.id}/command`, {
            method: "POST",
            headers,
            body: JSON.stringify({ command: "audit", arguments: '"first file" second third', runtime: "v2" }),
          })
          const body = yield* responseJson(result)
          expect({ status: result.status, body }).toMatchObject({ status: 200 })
          expect(JSON.stringify(body)).toContain("COMMAND_V2_DONE")
          expect(body).toMatchObject({ info: { variant: "high" } })
          const database = yield* Database.Service
          const inputs = yield* database.db
            .select()
            .from(SessionInputTable)
            .where(eq(SessionInputTable.session_id, session.id))
            .all()
            .pipe(Effect.orDie)
          expect(inputs).toHaveLength(1)
          expect(inputs[0]?.promoted_seq).not.toBeNull()
          expect(inputs[0]?.prompt.execution?.interactive).toBe(interactive)
          const requests = yield* llm.inputs
          expect(JSON.stringify(requests)).toContain("Audit first file then second third")
          expect(requests[0]?.model).toBe(subtask ? "child-model" : "test-model")
          const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
          expect(children).toHaveLength(subtask ? 1 : 0)
          if (subtask) {
            const child = yield* requestJson<{ data: SessionMessage.Message[] }>(
              `/api/session/${children[0]!.id}/message`,
              { headers },
            )
            expect(JSON.stringify(child.data)).toContain("COMMAND_CHILD_DONE")
          }
        }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
      { timeout: 60_000 },
    )

  for (const mixed of [false, true]) it.live(
    `summarizes legacy history through V2 with mixed projection=${mixed}`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const session = yield* createSession({
        title: "Legacy summary", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      }).pipe(provideInstanceEffect(directory))
      yield* createTextMessage(session.id, "LEGACY_SUMMARY_SOURCE").pipe(provideInstanceEffect(directory))
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      if (mixed) yield* requestJson(`/session/${session.id}/command`, {
        method: "POST", headers, body: JSON.stringify({ command: "lm", arguments: "", runtime: "v2" }),
      })
      yield* llm.text("Summary reviewed")
      const result = yield* requestJson(`/session/${session.id}/command`, {
        method: "POST", headers, body: JSON.stringify({ command: "summary", arguments: "", runtime: "v2" }),
      })
      expect(JSON.stringify(result)).not.toContain("No messages to summarize")
      expect(JSON.stringify(result)).not.toContain("Failed to generate")
      expect(JSON.stringify((yield* llm.inputs)[0]?.messages)).toContain("LEGACY_SUMMARY_SOURCE")
      const context = yield* requestJson(`/api/session/${session.id}/context`, { headers })
      expect(JSON.stringify(context)).toContain("LEGACY_SUMMARY_SOURCE")
      const legacy = yield* requestJson<SessionV1.WithParts[]>(`/session/${session.id}/message`, { headers })
      expect(legacy).toHaveLength(1)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  for (const finish of ["tool-calls", "stop"] as const) it.live(
    `settles Dynamic Workflow at its output budget with finish=${finish}`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      yield* Effect.promise(() => Bun.write(path.join(directory, "input.txt"), "Budget test input"))
      yield* llm.tool("workflow", {
        script: 'return await agent("Read input.txt then answer", { agentType: "general", maxTokens: 4 })',
        title: "Budget test",
      })
      if (finish === "tool-calls") yield* llm.push(reply().text("Preparing to answer").tool("read", {
        path: path.join(directory, "input.txt"),
      }).usage({ input: 10, output: 4 }))
      if (finish === "stop") yield* llm.text("FINAL_ANSWER", { usage: { input: 10, output: 4 } })
      yield* llm.text("Workflow notification received")
      const session = yield* createSession({
        title: "Budget test", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, {
        method: "POST", headers, body: JSON.stringify({ prompt: { text: "launch" } }),
      })
      const run = yield* pollWithTimeout(
        requestJson<{ runs: { status: string; agents: { status: string; resultKind: string }[]; returnValue: unknown }[] }>(
          "/experimental/dynamic-workflow/state", { headers },
        ).pipe(Effect.map(({ runs }) => runs[0]?.status !== "running" ? runs[0] : undefined)),
        "Workflow did not settle", "20 seconds",
      )
      expect(run.status).toBe(finish === "stop" ? "completed" : "failed")
      expect(run.agents[0]?.resultKind).toBe(finish === "stop" ? "ok" : "dead")
      const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
      expect(children).toHaveLength(1)
      const child = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${children[0]!.id}/message`, { headers })
      const last = child.data.find((message) => message.type === "assistant")
      if (finish === "tool-calls") expect(last?.type === "assistant" && last.error?.message).toContain("output token budget exhausted")
      if (finish === "stop") expect(last?.type === "assistant" && last.error).toBeUndefined()
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  for (const fails of [false, true])
    it.live(
      `forces V2 session summary even when automatic memory is disabled (${fails ? "failure" : "success"})`,
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLMServer
          const directory = yield* tmpdirScoped({ git: true })
          yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
          const session = yield* createSession({
            title: "Manual summary",
            agent: "general",
            model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
          }).pipe(provideInstanceEffect(directory))
          const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
          yield* llm.text("SOURCE_FOR_SUMMARY")
          yield* request(`/api/session/${session.id}/prompt`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: { text: "Remember the migration decision" }, resume: false }),
          })
          expect((yield* request(`/api/session/${session.id}/resume`, { method: "POST", headers })).status).toBe(204)
          const notes = path.join(
            Global.Path.config,
            "projects",
            directory.replace(/[^a-zA-Z0-9]/g, "-"),
            session.id,
            "session-memory",
            "summary.md",
          )
          if (fails) yield* llm.error(400, { error: { message: "SUMMARY_EXPECTED_FAILURE" } })
          if (!fails) {
            yield* llm.tool("edit", {
              path: notes,
              oldString: "# Task specification",
              newString: "# Task specification\nV2_FORCED_SUMMARY",
            })
            yield* llm.text("summary saved")
          }
          const result = yield* request(`/session/${session.id}/command`, {
            method: "POST",
            headers,
            body: JSON.stringify({ command: "summary", arguments: "", runtime: "v2" }),
          })
          const body = yield* responseJson(result)
          expect({ status: result.status, body }).toMatchObject({ status: 200 })
          if (fails) {
            expect(JSON.stringify(body)).toContain("Failed to generate session summary")
            expect(JSON.stringify(body)).toContain("SUMMARY_EXPECTED_FAILURE")
            expect(JSON.stringify(body)).not.toContain("Session summary updated")
          }
          if (!fails) expect(yield* Effect.promise(() => Bun.file(notes).text())).toContain("V2_FORCED_SUMMARY")
          expect(JSON.stringify((yield* llm.inputs)[1])).toContain("SOURCE_FOR_SUMMARY")
          const restored = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers })
          const notices = restored.data.filter((message) => message.type === "synthetic" && message.metadata?.memoryCommandOutput === true)
          expect(notices).toHaveLength(2)
          expect(JSON.stringify(notices)).toContain(fails ? "SUMMARY_EXPECTED_FAILURE" : "V2_FORCED_SUMMARY")
          expect(notices.map((message) => message.metadata?.modelVisible)).toEqual([false, false])
        }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
      { timeout: 90_000 },
    )

  for (const command of ["lm", "local-memory", "summary"] as const) it.instance(
    `restores local ${command} command output without a provider turn`,
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({
          title: "Local memory",
          agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("model") },
        })
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const response = yield* request(`/session/${session.id}/command`, {
          method: "POST",
          headers,
          body: JSON.stringify({ command, arguments: "", runtime: "v2", model: "test/model" }),
        })
        expect(response.status).toBe(200)
        const restored = yield* requestJson<{ data: SessionMessage.Message[] }>(
          `/api/session/${session.id}/message?order=asc`,
          { headers },
        )
        expect(restored.data).toHaveLength(2)
        expect(restored.data[0]).toMatchObject({
          type: "synthetic",
          text: `/${command}`,
          metadata: { displayRole: "user", modelVisible: false },
        })
        const output = (yield* responseJson(response)) as { parts: { text: string }[] }
        if (command === "summary") expect(output.parts[0]?.text).toBe("No messages to summarize.")
        expect(restored.data[1]).toMatchObject({
          type: "synthetic",
          text: output.parts[0]!.text,
          metadata: { displayRole: "assistant", modelVisible: false },
        })
        expect(
          toLLMMessages(
            Schema.decodeUnknownSync(Schema.Array(SessionMessage.Message))(restored.data),
            Model.make({ id: "model", provider: "test", route: OpenAIChat.route }),
          ),
        ).toHaveLength(0)
        const database = yield* Database.Service
        expect(
          yield* database.db
            .select()
            .from(SessionInputTable)
            .where(eq(SessionInputTable.session_id, session.id))
            .all()
            .pipe(Effect.orDie),
        ).toHaveLength(0)
      }),
    { timeout: 30_000 },
  )

  for (const outcome of ["failed", "killed"] as const)
    it.live(
      `settles V2 Dynamic Workflow children when ${outcome}`,
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLMServer
          yield* llm.tool("workflow", {
            script:
              'const result = await agent("DYNAMIC_TERMINAL_TEST", { agentType: "general", maxTokens: 128 }); if (result.kind !== "ok") throw new Error("child failed"); return result',
            title: "Terminal integration",
          })
          if (outcome === "failed") {
            yield* llm.error(400, { error: { message: "DYNAMIC_EXPECTED_FAILURE" } })
            yield* llm.error(400, { error: { message: "DYNAMIC_EXPECTED_FAILURE" } })
          }
          if (outcome === "killed") yield* llm.toolHang("read", '{"path":')
          yield* llm.text("TERMINAL_NOTIFICATION")
          const directory = yield* tmpdirScoped({ git: true })
          yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
          const session = yield* createSession({
            title: "Workflow terminal",
            agent: "general",
            model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
            permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
          }).pipe(provideInstanceEffect(directory))
          const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
          yield* request(`/api/session/${session.id}/prompt`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: { text: "Run the terminal test" } }),
          })
          const state = requestJson<{ runs: { runId: string; status: string; agents: { status: string }[] }[] }>(
            "/experimental/dynamic-workflow/state",
            { headers },
          )
          if (outcome === "killed") {
            yield* llm.wait(2)
            const run = yield* pollWithTimeout(
              state.pipe(Effect.map(({ runs }) => runs[0])),
              "Workflow was not registered",
              "15 seconds",
            )
            const child = (yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, {
              headers,
            }))[0]!
            yield* pollWithTimeout(
              requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${child.id}/message`, { headers }).pipe(
                Effect.map(({ data }) => (data.some((message) => message.type === "assistant") ? true : undefined)),
              ),
              "Child provider turn did not start",
              "10 seconds",
            )
            expect(
              yield* requestJson("/experimental/dynamic-workflow/control", {
                method: "POST",
                headers,
                body: JSON.stringify({ action: "kill", runId: run.runId }),
              }),
            ).toMatchObject({ ok: true })
          }
          yield* pollWithTimeout(
            state.pipe(Effect.map(({ runs }) => (runs[0]?.status === outcome ? true : undefined))),
            "Workflow did not settle",
            "20 seconds",
          )
          const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
          expect(children).toHaveLength(outcome === "failed" ? 2 : 1)
          const settled = yield* pollWithTimeout(
            requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${children[0]!.id}/message`, { headers }).pipe(
              Effect.map(({ data }) => data.find((message) => message.type === "assistant" && message.error)),
            ),
            "Child error was not persisted",
            "10 seconds",
          )
          if (outcome === "killed")
            expect(settled.type === "assistant" && settled.error?.message).toContain("interrupted")
          expect(yield* llm.calls).toBeLessThanOrEqual(outcome === "failed" ? 4 : 3)
        }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
      { timeout: 90_000 },
    )

  it.live(
    "restarts a V2 Dynamic Workflow child through the HTTP control boundary",
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.tool("workflow", { script: 'return await agent("RESTART_CHILD", { agentType: "general", maxTokens: 128 })', title: "Restart integration" })
      yield* llm.toolHang("read", '{"path":')
      yield* llm.text("REPLACEMENT_RESULT", { usage: { input: 20, output: 7 } })
      yield* llm.text("RESTART_NOTIFICATION")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const session = yield* createSession({
        title: "Restart host", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Run the restart test" } }) })
      yield* llm.wait(2)
      const state = requestJson<{ runs: { runId: string; status: string; returnValue?: unknown }[] }>("/experimental/dynamic-workflow/state", { headers })
      const run = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs[0])), "Workflow missing", "15 seconds")
      const oldChild = (yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers }))[0]!
      yield* pollWithTimeout(requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${oldChild.id}/message`, { headers }).pipe(
        Effect.map(({ data }) => data.some((message) => message.type === "assistant") ? true : undefined)), "Child did not start", "10 seconds")
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "restart_agent", runId: run.runId, agentId: 0 }) })).toMatchObject({ ok: true })
      const finished = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs[0]?.status === "completed" ? runs[0] : undefined)), "Restarted workflow did not complete", "20 seconds")
      expect(finished.returnValue).toBe("REPLACEMENT_RESULT")
      const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
      expect(children).toHaveLength(2)
      const old = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${oldChild.id}/message`, { headers })
      expect(old.data.some((message) => message.type === "assistant" && message.error?.message.includes("interrupted"))).toBe(true)
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "restart_agent", runId: run.runId, agentId: 0 }) })).toMatchObject({ ok: false })
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  it.live(
    "runs Dynamic Workflow children and completion notifications through V2",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* llm.tool("workflow", {
          script:
            'return await agent("DYNAMIC_V2_CHILD", { agentType: "general", model: "test/child-model", maxTokens: 512 })',
          title: "V2 integration",
        })
        yield* llm.text("DYNAMIC_V2_CHILD_DONE", { usage: { input: 20, output: 7 } })
        yield* llm.text("WORKFLOW_NOTIFICATION_RECEIVED")
        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        yield* Effect.promise(async () => {
          const file = Bun.file(path.join(directory, "stodex.json"))
          const config = await file.json()
          config.providers.test.models["child-model"] = {
            ...config.providers.test.models["test-model"],
            api: { id: "child-model" },
          }
          await Bun.write(file, JSON.stringify(config))
        })
        const session = yield* createSession({
          title: "Dynamic V2 integration",
          agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
          permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
        }).pipe(provideInstanceEffect(directory))
        expect(
          (yield* request(`/api/session/${session.id}/prompt`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: { text: "launch the dynamic workflow" } }),
          })).status,
        ).toBe(200)
        yield* pollWithTimeout(
          requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
            Effect.map(({ data }) =>
              JSON.stringify(data).includes("WORKFLOW_NOTIFICATION_RECEIVED") ? true : undefined,
            ),
          ),
          "Dynamic Workflow did not notify its V2 host",
          "20 seconds",
        )
        const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
        expect(children).toHaveLength(1)
        expect(children[0]?.metadata?.dynamicWorkflow).toMatchObject({
          hostSessionID: session.id,
          outputTokenBudget: 512,
        })
        const child = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${children[0]!.id}/message`, {
          headers,
        })
        expect(JSON.stringify(child.data)).toContain("DYNAMIC_V2_CHILD_DONE")
        const database = yield* Database.Service
        const inputs = yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, children[0]!.id))
          .all()
          .pipe(Effect.orDie)
        expect(inputs).toHaveLength(1)
        expect(inputs[0]?.promoted_seq).not.toBeNull()
        expect(JSON.stringify((yield* llm.inputs)[0]?.tools)).toContain('"workflow"')
        const state = yield* requestJson<{ runs: { agents: { tokenCount?: number; model?: string }[] }[] }>(
          `/experimental/dynamic-workflow/state`,
          { headers },
        )
        expect(state.runs[0]?.agents[0]).toMatchObject({ tokenCount: 27, model: "test/child-model" })
        expect((yield* llm.inputs)[1]?.model).toBe("child-model")
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  it.live(
    "advertises and executes Static Coordinator tools through the v2 registry",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* llm.tool("coordinator_execution", { mode: "list" })
        yield* llm.text("static coordinator list completed")
        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url)
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        const session = yield* createSession({
          title: "v2 coordinator tools",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        }).pipe(provideInstanceEffect(directory))

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: { text: "show static workflow executions" } }),
        })
        expect(prompt.status).toBe(200)
        yield* pollWithTimeout(
          requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
            Effect.map(({ data }) =>
              JSON.stringify(data).includes("static coordinator list completed") ? true : undefined,
            ),
          ),
          "V2 Static Coordinator list did not complete",
          "30 seconds",
        )

        const advertised = JSON.stringify((yield* llm.inputs)[0]?.tools)
        for (const name of [
          "coordinator_execution",
          "coordinator_graph",
          "coordinator_status",
          "coordinator_control",
        ]) {
          expect(advertised).toContain(name)
        }
        expect(JSON.stringify((yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers })).data)).toContain(
          "当前会话没有执行历史。",
        )
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  it.live("saving workflows rejects command collisions and refreshes an already loaded command cache", () => Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true, config: { command: { "custom-check": { template: "Existing custom command" } } } })
    const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
    yield* requestJson("/command", { headers })
    yield* Effect.promise(() => Bun.write(path.join(directory, ".stodex/workflow-runs/wfr_http_save/script.js"), 'return "saved via HTTP"'))
    const { createCoordinatorExecution, publishTaskGraph } = yield* Effect.promise(() => import("../../src/tool/coordinator-state"))
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: "http-save-host", mode: "ensure" })
    publishTaskGraph(execution, { version: 1, tasks: [{ id: "inspect", type: "lesson", title: "Inspect", prompt: "Inspect the source", outputs: [] }] }, 0)
    for (const kind of ["dynamic", "static"] as const) {
      for (const name of ["review", "custom-check"]) {
        const rejected = yield* requestJson<{ ok: boolean; reason?: string }>(`/experimental/${kind === "dynamic" ? "dynamic-workflow" : "coordinator"}/save`, {
          method: "POST", headers, body: JSON.stringify({ runId: kind === "dynamic" ? "wfr_http_save" : execution.id, name, scope: "project" }),
        })
        expect(rejected.ok).toBe(false)
        expect(rejected.reason).toContain(`Command /${name} already exists`)
        expect(yield* Effect.promise(() => Bun.file(path.join(directory, `.stodex/${kind === "dynamic" ? `workflows/${name}.js` : `static-workflows/${name}.json`}`)).exists())).toBe(false)
      }
      const result = yield* requestJson<{ ok: boolean; path: string }>(`/experimental/${kind === "dynamic" ? "dynamic-workflow" : "coordinator"}/save`, {
        method: "POST", headers, body: JSON.stringify({ runId: kind === "dynamic" ? "wfr_http_save" : execution.id, name: `http-${kind}`, scope: "project" }),
      })
      expect(result.ok).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(result.path).exists())).toBe(true)
      const commands = yield* requestJson<Array<{ name: string; source: string }>>("/command", { headers })
      expect(commands.find((command) => command.name === `http-${kind}`)?.source).toBe("workflow")
    }
  }), { timeout: 30000 })

  it.live("fences stale Static Agent controls at the HTTP boundary", () => Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    const { createCoordinatorExecution, writeTaskGraph, readTaskRuntime, issueTaskDispatch, writeTaskRuntime,
      claimCoordinatorDispatch, registerCoordinatorJob, listCoordinatorOutbox } = yield* Effect.promise(() => import("../../src/tool/coordinator-state"))
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: "http-job-guard", mode: "ensure" })
    const graph = { tasks: [{ id: "inspect", type: "lesson", title: "Inspect", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "inspect", runtime.tasks.inspect!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory, dispatch, "worker", "current-agent").ok).toBe(true)
    registerCoordinatorJob({ execution, id: "current-agent", dispatch_key: dispatch, task_id: "inspect", role: "worker" })
    const before = readTaskRuntime(execution, graph)
    const outbox = listCoordinatorOutbox(execution)
    const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
    for (const action of ["cancel_task", "retry_task"]) {
      const result = yield* requestJson<{ ok: boolean; reason?: string }>("/experimental/coordinator/control", {
        method: "POST", headers, body: JSON.stringify({ executionID: execution.id, taskID: "inspect", expectedJobID: "old-agent", action }),
      })
      expect(result.ok).toBe(false)
      expect(result.reason).toContain("已结束或已被替换")
    }
    expect(readTaskRuntime(execution, graph).tasks).toEqual(before.tasks)
    expect(listCoordinatorOutbox(execution)).toEqual(outbox)
    expect((yield* requestJson<{ ok: boolean }>("/experimental/coordinator/control", {
      method: "POST", headers, body: JSON.stringify({ executionID: execution.id, taskID: "inspect", expectedJobID: "current-agent", action: "cancel_task" }),
    })).ok).toBe(true)
  }), { timeout: 30000 })

  it.live(
    "executes the Static Coordinator graph, status, and control tools through v2",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const match = (hit: { body: Record<string, unknown> }) =>
          JSON.stringify(hit.body).includes("exercise every static coordinator control")
        yield* llm.toolMatch(match, "coordinator_execution", { mode: "new", label: "v2 coordinator surface" })
        yield* llm.toolMatch(match, "coordinator_graph", {})
        yield* llm.toolMatch(match, "coordinator_status", {})
        yield* llm.toolMatch(match, "coordinator_control", { action: "cancel_execution", reason: "v2 test" })

        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url)
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        const session = yield* createSession({
          title: "v2 coordinator control surface",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        }).pipe(provideInstanceEffect(directory))

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: { text: "exercise every static coordinator control" } }),
        })
        expect(prompt.status).toBe(200)
        yield* pollWithTimeout(
          requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
            Effect.map(({ data }) => (JSON.stringify(data).includes("执行已取消") ? true : undefined)),
          ),
          "V2 Static Coordinator control surface did not complete",
          "30 seconds",
        )

        const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(
          `/api/session/${session.id}/message`,
          { headers },
        )
        const transcript = JSON.stringify(messages.data)
        expect(transcript).toContain("coordinator_graph")
        expect(transcript).toContain("执行状态：paused")
        expect(transcript).toContain("执行已取消")
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 60_000 },
  )

  it.instance(
    "durably records one v2 prompt for exact message-ID retries",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "v2 prompt recording" })

        const format = {
          type: "json_schema" as const,
          schema: { type: "object", properties: { result: { type: "string" } }, required: ["result"] },
          retryCount: 2,
        }
        const system = "Apply this request-specific instruction."
        const tools = { echo: false, defect: true }
        const recordPrompt = () =>
          request(`/api/session/${session.id}/prompt`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              id: "msg_http_prompt",
              prompt: { text: "hello", format, system, tools },
              resume: false,
            }),
          })
        const first = yield* recordPrompt()
        const retried = yield* recordPrompt()
        type PromptBody = {
          id: string
          prompt: {
            text: string
            format?: typeof format | { type: "text" }
            system?: string
            tools?: Record<string, boolean>
          }
          delivery: string
          promotedSeq?: number
        }
        const firstBody = yield* json<{ data: PromptBody }>(first)
        const retriedBody = yield* json<{ data: PromptBody }>(retried)
        expect(first.status).toBe(200)
        expect(retried.status).toBe(200)
        expect(retriedBody).toEqual(firstBody)
        expect(firstBody).toMatchObject({
          data: { id: "msg_http_prompt", prompt: { text: "hello", format, system, tools }, delivery: "steer" },
        })

        const messages = yield* requestJson<{ data: PromptBody[] }>(`/api/session/${session.id}/message`, {
          headers,
        })
        expect(messages.data).toHaveLength(0)
        const admitted = yield* Database.Service.use(({ db }) =>
          db
            .select()
            .from(SessionInputTable)
            .where(eq(SessionInputTable.id, SessionMessage.ID.make("msg_http_prompt")))
            .get()
            .pipe(Effect.orDie),
        )
        expect(admitted).toMatchObject({
          id: "msg_http_prompt",
          session_id: session.id,
          delivery: "steer",
          promoted_seq: null,
        })
        const conflict = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ id: "msg_http_prompt", prompt: { text: "hello", format: { type: "text" } } }),
        })
        expect(conflict.status).toBe(409)
        expect(yield* responseJson(conflict)).toEqual({
          _tag: "ConflictError",
          message: "Prompt message ID conflicts with an existing durable record: msg_http_prompt",
          resource: "msg_http_prompt",
        })

        const wakeID = SessionMessage.ID.make("msg_http_wake")
        const wake = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ id: wakeID, prompt: { text: "hello again" } }),
        })
        expect(wake.status).toBe(200)
        const message = yield* pollWithTimeout(
          requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
            Effect.map(({ data }) => data.find((message) => message.id === wakeID)),
          ),
          "V2 prompt was not promoted after wake",
          "10 seconds",
        )
        expect(message).toMatchObject({ id: wakeID, type: "user" })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  for (const requestID of [undefined, "compact-http-correlation"] as const) {
    it.live(
      `compacts a v2 session through the public HttpApi (request ID: ${requestID ?? "omitted"})`,
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLMServer
          yield* llm.text("durable compact summary", { usage: { input: 4, output: 3 } })

          const directory = yield* tmpdirScoped({ git: true })
          yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
          const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
          const session = yield* createSession({
            title: "v2 compact",
            agent: "build",
            model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
          }).pipe(provideInstanceEffect(directory))

          const eventService = yield* EventV2.Service
          yield* eventService.publish(SessionEvent.Prompted, {
            sessionID: session.id,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            prompt: Prompt.make({ text: "preserve this context" }),
            delivery: "steer",
          })

          const query = requestID ? `?requestID=${encodeURIComponent(requestID)}` : ""
          const compact = yield* request(`/api/session/${session.id}/compact${query}`, { method: "POST", headers })
          expect(compact.status).toBe(204)

          const database = yield* Database.Service
          const events = yield* database.db.select().from(EventTable)
            .where(eq(EventTable.aggregate_id, session.id)).all().pipe(Effect.orDie)
          const started = events.filter(event => event.type === "session.next.compaction.started.1")
          expect(started).toHaveLength(1)
          expect(started[0]?.data.requestID).toBe(requestID)

          const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
            headers,
          })
          expect(messages.data.find((message) => message.type === "compaction")).toMatchObject({
            type: "compaction",
            reason: "manual",
            summary: "durable compact summary",
          })
          expect(yield* llm.calls).toBe(1)
        }).pipe(
          Effect.provide(TestLLMServer.layer),
          Effect.provide(AppNodeBuilder.build(LayerNode.group([CrossSpawnSpawner.node, EventV2.node, SessionProjector.node]))),
        ),
      { timeout: 20_000 },
    )
  }

  it.live(
    "routes legacy summarize through v2 compaction without starting the legacy loop",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* llm.text("assistant response", { usage: { input: 2, output: 2 } })
        yield* llm.text("legacy route compact summary", { usage: { input: 4, output: 3 } })

        const directory = yield* tmpdirScoped({ git: true })
        yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
        const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
        const session = yield* createSession({
          title: "legacy summarize",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        }).pipe(provideInstanceEffect(directory))

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: { text: "summarize this context" } }),
        })
        expect(prompt.status).toBe(200)
        yield* responseJson(prompt)
        yield* waitForCompletedAssistant(session.id, headers)

        const summarize = yield* request(pathFor(SessionPaths.summarize, { sessionID: session.id }), {
          method: "POST",
          headers,
          body: JSON.stringify({ providerID: "test", modelID: "test-model", auto: false }),
        })
        expect(summarize.status).toBe(200)
        expect(yield* responseJson(summarize)).toBe(true)

        const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, {
          headers,
        })
        expect(messages.data.find((message) => message.type === "compaction")).toMatchObject({
          type: "compaction",
          reason: "manual",
          summary: "legacy route compact summary",
        })
        expect(yield* llm.calls).toBe(2)
        expect(yield* llm.pending).toBe(0)
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 20_000 },
  )

  it.instance(
    "returns safe v2 unknown errors for corrupt projected messages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "v2 corrupt message" })
        yield* insertCorruptV2Message(session.id)

        const messages = yield* request(`/api/session/${session.id}/message`, {
          headers: { "x-opencode-directory": test.directory },
        })
        const messagesBody = yield* responseJson(messages)
        expect(messages.status).toBe(500)
        expect(messagesBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((messagesBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(messagesBody)).not.toContain("assistant")

        const context = yield* request(`/api/session/${session.id}/context`, {
          headers: { "x-opencode-directory": test.directory },
        })
        const contextBody = yield* responseJson(context)
        expect(context.status).toBe(500)
        expect(contextBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((contextBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(contextBody)).not.toContain("assistant")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves sessions with migrated summary diffs missing file details",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "legacy diff" })
        yield* setLegacySummaryDiff(session.id)

        const response = yield* request(pathFor(SessionPaths.get, { sessionID: session.id }), {
          headers: { "x-opencode-directory": test.directory },
        })

        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).summary?.diffs).toEqual([{ additions: 1, deletions: 0 }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves lifecycle mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }

        const createdEmpty = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
        })
        expect(createdEmpty.id).toBeTruthy()

        const created = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "created" }),
        })
        expect(created.title).toBe("created")

        const updated = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: created.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: "updated", time: { archived: 1 } }),
        })
        expect(updated).toMatchObject({ id: created.id, title: "updated", time: { archived: 1 } })

        const forked = yield* requestJson<Session.Info>(pathFor(SessionPaths.fork, { sessionID: created.id }), {
          method: "POST",
          headers,
        })
        expect(forked.id).not.toBe(created.id)

        const forkedWithoutContentType = yield* requestJson<Session.Info>(
          pathFor(SessionPaths.fork, { sessionID: created.id }),
          {
            method: "POST",
            headers: { "x-opencode-directory": test.directory },
          },
        )
        expect(forkedWithoutContentType.id).not.toBe(created.id)

        const invalidFork = yield* request(pathFor(SessionPaths.fork, { sessionID: created.id }), {
          method: "POST",
          headers,
          body: "{",
        })
        expect(invalidFork.status).toBe(400)

        const forkedWhitespace = yield* requestJson<Session.Info>(
          pathFor(SessionPaths.fork, { sessionID: created.id }),
          {
            method: "POST",
            headers,
            body: "  \n",
          },
        )
        expect(forkedWhitespace.id).not.toBe(created.id)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.abort, { sessionID: created.id }), {
            method: "POST",
            headers,
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.remove, { sessionID: created.id }), {
            method: "DELETE",
            headers,
          }),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "replaces session permissions when the permission mode changes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({
          permission: [
            { permission: "bash", pattern: "*", action: "deny" },
            { permission: "coordinator_execution", pattern: "*", action: "deny" },
            { permission: "workflow.start", pattern: "*", action: "deny" },
          ],
        })
        const permission = [
          { permission: "edit", pattern: "*", action: "allow" as const },
          { permission: "bash", pattern: "*", action: "ask" as const },
          { permission: "workflow.start", pattern: "*", action: "ask" as const },
        ]

        const updated = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: session.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ permission }),
        })

        expect(updated.permission).toEqual(permission)
        expect(updated.permission).not.toContainEqual({
          permission: "coordinator_execution",
          pattern: "*",
          action: "deny",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "persists selected workspace id when creating a session",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = true
        const project = yield* Project.use.fromDirectory(test.directory)
        const workspace = yield* createLocalWorkspace({
          projectID: project.project.id,
          type: "session-create-workspace",
          directory: path.join(test.directory, ".workspace-local"),
        })

        const created = yield* requestJson<Session.Info>(`${SessionPaths.create}?workspace=${workspace.id}`, {
          method: "POST",
          headers: { "x-opencode-directory": test.directory, "content-type": "application/json" },
          body: JSON.stringify({ title: "workspace session" }),
        })
        const messages = yield* request(
          `${pathFor(SessionPaths.messages, { sessionID: created.id })}?workspace=${workspace.id}`,
          {
            headers: { "x-opencode-directory": test.directory },
          },
        )

        expect(created).toMatchObject({ id: created.id, workspaceID: workspace.id })
        expect(messages.status).toBe(200)
        expect(yield* getWorkspaceID(created.id)).toEqual({ workspaceID: workspace.id })
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "validates archived timestamp values",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "archived" })
        const body = JSON.stringify({ time: { archived: -1 } })

        const response = yield* request(pathFor(SessionPaths.update, { sessionID: session.id }), {
          method: "PATCH",
          headers,
          body,
        })
        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).time.archived).toBe(-1)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "uses project-scoped path and directory precedence",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const currentDir = path.join(test.directory, "packages", "opencode", "src")
        yield* Effect.promise(() => mkdir(currentDir, { recursive: true }))

        const store = yield* InstanceStore.Service
        const { pathSession, pathlessSession } = yield* store.provide(
          { directory: currentDir },
          Effect.gen(function* () {
            return {
              pathSession: yield* createSession(),
              pathlessSession: yield* createSession(),
            }
          }).pipe(Effect.provideService(TestInstance, { directory: currentDir })),
        )
        yield* clearSessionPath(pathlessSession.id)

        const query = new URLSearchParams({
          scope: "project",
          path: "packages/opencode/src",
          directory: currentDir,
        })
        const headers = { "x-opencode-directory": test.directory }
        const sessions = (yield* json<Session.Info[]>(
          yield* request(`${SessionPaths.list}?${query}`, { headers }),
        )).map((item) => item.id)

        expect(sessions).toContain(pathSession.id)
        expect(sessions).not.toContain(pathlessSession.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "filters an empty root path by the routed directory",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const currentDir = path.join(test.directory, "current")
        const siblingDir = path.join(test.directory, "sibling")
        yield* Effect.promise(() => mkdir(currentDir, { recursive: true }))
        yield* Effect.promise(() => mkdir(siblingDir, { recursive: true }))

        const current = yield* createSession({ title: "current-root" }).pipe(provideInstanceEffect(currentDir))
        const sibling = yield* createSession({ title: "sibling-root" }).pipe(provideInstanceEffect(siblingDir))
        const query = new URLSearchParams({ directory: currentDir, path: "", roots: "true" })
        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?${query}`, {
          headers: { "x-opencode-directory": test.directory },
        })
        const ids = listed.map((item) => item.id)
        expect(ids).toContain(current.id)
        expect(ids).not.toContain(sibling.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "lists sessions created through an equivalent directory hint",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const hint = test.directory + path.sep
        const headers = { "x-opencode-directory": hint, "content-type": "application/json" }
        const created = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "hinted" }),
        })

        const query = new URLSearchParams({ directory: hint, roots: "true" })
        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?${query}`, { headers })
        expect(listed.map((item) => item.id)).toContain(created.id)

        const globalQuery = new URLSearchParams({ directory: hint })
        const global = yield* requestJson<Session.Info[]>(`${ExperimentalPaths.session}?${globalQuery}`, { headers })
        expect(global.map((item) => item.id)).toContain(created.id)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "lists Windows sessions for equivalent directory spellings",
    () =>
      Effect.gen(function* () {
        if (process.platform !== "win32") return
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const created = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "windows spelling" }),
        })

        const forwardSlashes = test.directory.replaceAll("\\", "/")
        const lowercaseDrive = test.directory.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
        const trailingSeparator = `${test.directory}\\`
        for (const spelling of [forwardSlashes, lowercaseDrive, trailingSeparator]) {
          const query = new URLSearchParams({ directory: spelling, roots: "true" })
          const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?${query}`, { headers })
          expect({ spelling, ids: listed.map((item) => item.id) }).toEqual({ spelling, ids: [created.id] })
        }
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
    { timeout: 15000 },
  )

  it.instance(
    "lists Windows sessions created through the global worktree sentinel",
    () =>
      Effect.gen(function* () {
        if (process.platform !== "win32") return
        const globalWorktreeSentinel = "/"
        const headers = { "x-opencode-directory": globalWorktreeSentinel, "content-type": "application/json" }
        const driveRootSession = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "created at drive root" }),
        })
        expect(driveRootSession.directory).toMatch(/^[A-Za-z]:\\$/)

        const query = new URLSearchParams({ directory: globalWorktreeSentinel, roots: "true" })
        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?${query}`, { headers })
        expect(listed.map((item) => item.id)).toContain(driveRootSession.id)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
    { timeout: 15000 },
  )

  it.instance(
    "serves paginated message link headers",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "messages" })
        yield* createTextMessage(session.id, "first")
        yield* createTextMessage(session.id, "second")
        const route = `${pathFor(SessionPaths.messages, { sessionID: session.id })}?limit=1`

        const response = yield* request(route, { headers })

        expect(response.headers["x-next-cursor"]).toBeTruthy()
        expect(response.headers["link"]).toContain("limit=1")
        expect(response.headers["access-control-expose-headers"]?.toLowerCase()).toContain("x-next-cursor")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves message mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "messages" })
        const first = yield* createTextMessage(session.id, "first")
        const second = yield* createTextMessage(session.id, "second")

        const updated = yield* requestJson<SessionV1.Part>(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: first.info.id,
            partID: first.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...first.part, text: "updated" }),
          },
        )
        expect(updated).toMatchObject({ id: first.part.id, type: "text", text: "updated" })

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deletePart, {
              sessionID: session.id,
              messageID: first.info.id,
              partID: first.part.id,
            }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deleteMessage, { sessionID: session.id, messageID: second.info.id }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "rejects part updates whose path and body ids disagree",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "part mismatch" })
        const message = yield* createTextMessage(session.id, "first")
        const response = yield* request(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: message.info.id,
            partID: message.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...message.part, id: PartID.ascending() }),
          },
        )

        expect(response.status).toBe(400)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves remaining non-LLM session mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "remaining" })

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.revert, { sessionID: session.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ messageID: MessageID.ascending() }),
          }),
        ).toMatchObject({ id: session.id })

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.unrevert, { sessionID: session.id }), {
            method: "POST",
            headers,
          }),
        ).toMatchObject({ id: session.id })

        const permissionID = String(PermissionV1.ID.ascending())
        const permission = yield* request(
          pathFor(SessionPaths.permissions, {
            sessionID: session.id,
            permissionID,
          }),
          {
            method: "POST",
            headers,
            body: JSON.stringify({ response: "once" }),
          },
        )
        expect(permission.status).toBe(404)
        expect(yield* responseJson(permission)).toEqual({
          _tag: "PermissionNotFoundError",
          requestID: permissionID,
          message: `Permission request not found: ${permissionID}`,
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  for (const operation of ["revert", "unrevert"] as const) {
    it.instance(
      `${operation} reports snapshot restore failure and permits retry without losing revert state`,
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const sessions = yield* Session.Service
          const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
          const session = yield* createSession({ title: "restore failure" })
          const first = yield* createTextMessage(session.id, "first turn")
          const second = yield* createTextMessage(session.id, "second turn")
          const source = Bun.file(path.join(test.directory, "source.txt"))
          yield* Effect.promise(() => Bun.write(source, "current source\n"))
          const reverted = yield* requestJson<Session.Info>(pathFor(SessionPaths.revert, { sessionID: session.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ messageID: second.info.id }),
          })
          if (!reverted.revert?.snapshot) throw new Error("Expected a real saved snapshot")

          const damaged = { ...reverted.revert, snapshot: "missing-snapshot-tree" }
          yield* sessions.setRevert({ sessionID: session.id, revert: damaged, summary: reverted.summary })
          const url = pathFor(SessionPaths[operation], { sessionID: session.id })
          const init = {
            method: "POST",
            headers,
            body: operation === "revert" ? JSON.stringify({ messageID: first.info.id }) : undefined,
          }
          const failure = yield* request(url, init)
          expect(failure.status).toBe(500)
          expect(yield* responseJson(failure)).toEqual({
            _tag: "UnknownError",
            message: expect.stringContaining("Failed to read snapshot tree:"),
          })
          expect((yield* sessions.get(session.id)).revert).toEqual(damaged)
          expect((yield* sessions.messages({ sessionID: session.id })).map((message) => message.info.id)).toEqual([
            first.info.id,
            second.info.id,
          ])
          expect(yield* Effect.promise(() => source.text())).toBe("current source\n")

          yield* sessions.setRevert({ sessionID: session.id, revert: reverted.revert, summary: reverted.summary })
          const retried = yield* requestJson<Session.Info>(url, init)
          expect(retried.id).toBe(session.id)
          expect(retried.revert?.messageID).toBe(operation === "revert" ? first.info.id : undefined)
          expect(yield* Effect.promise(() => source.text())).toBe("current source\n")
        }),
      { git: true, config: { formatter: false, lsp: false } },
      30_000,
    )
  }
})


it.instance("serves persistent goal commands and replacement confirmation", () => Effect.gen(function* () {
  const test = yield* TestInstance
  const session = yield* createSession({ title: "Goal API" })
  const url = `/session/${session.id}/goal`
  const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
  const get = yield* request(url, { headers })
  expect(get.status).toBe(200)
  expect(yield* responseJson(get)).toBeNull()
  const created = yield* request(url, { headers, method: "POST", body: JSON.stringify({ arguments: "Verify all requirements" }) })
  expect(created.status).toBe(200)
  expect(yield* responseJson(created)).toMatchObject({ shouldQuery: true, needsConfirmation: false, goal: { objective: "Verify all requirements", status: "active" } })
  const replace = yield* request(url, { headers, method: "POST", body: JSON.stringify({ arguments: "Replace it" }) })
  expect(yield* responseJson(replace)).toMatchObject({ shouldQuery: false, needsConfirmation: true, goal: { objective: "Verify all requirements" } })
  const paused = yield* request(url, { headers, method: "POST", body: JSON.stringify({ arguments: "pause" }) })
  expect(yield* responseJson(paused)).toMatchObject({ shouldQuery: false, goal: { status: "paused" } })
  const cleared = yield* request(url, { headers, method: "POST", body: JSON.stringify({ arguments: "clear" }) })
  expect(yield* responseJson(cleared)).toMatchObject({ goal: null })
}))
