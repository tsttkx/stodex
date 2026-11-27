import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { Goal } from "@stodex-ai/schema/goal"
import { Workbench } from "@stodex-ai/schema/workbench"
import { afterEach, describe, expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import http from "node:http"
import { Cause, Config, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { Model } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols/openai-chat"
import { toLLMMessages } from "@stodex-ai/core/session/runner/to-llm-message"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Flag } from "@stodex-ai/core/flag/flag"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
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
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { EventTable } from "@stodex-ai/core/event/sql"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionInput } from "@stodex-ai/core/session/input"
import { updateMetadata } from "@stodex-ai/core/session/info"
import { PartTable, SessionInputTable, SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Global } from "@stodex-ai/core/global"
import { ModelV2 } from "@stodex-ai/core/model"
import { TaskStore } from "@stodex-ai/core/task-store"
import { ProviderV2 } from "@stodex-ai/core/provider"
import * as DateTime from "effect/DateTime"
import { eq, sql } from "drizzle-orm"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, provideInstanceEffect, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { TestLLMServer, reply } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { listWorkbench } from "../../src/workbench/store"

const originalWorkspaces = Flag.STODEX_EXPERIMENTAL_WORKSPACES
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
  Layer.provideMerge(Layer.suspend(() => {
    const server = http.createServer()
    return HttpServer.layerTestClient.pipe(
      Layer.provide(Layer.fresh(FetchHttpClient.layer).pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
      )),
      Layer.provideMerge(NodeHttpServer.layer(() => server, { port: 0, disablePreemptiveShutdown: true }).pipe(
        // Test assertions settle their requests before teardown. Close transport
        // sockets before awaiting Node's shutdown callback, including on Bun.
        Layer.tap(() => Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))),
      )),
    )
  })),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

function pathFor(path: string, params: Record<string, string>) {
  return Object.entries(params).reduce((result, [key, value]) => result.replace(`:${key}`, value), path)
}

function createSession(input?: Session.CreateInput) {
  return Session.use.create(input)
}

function summaryEdit(body: Record<string, unknown>, marker: string) {
  const messages = body.messages as { content: string | { text?: string }[] | null }[]
  const prompt = messages.flatMap((message) =>
    typeof message.content === "string" ? [message.content] : message.content?.map((part) => part.text ?? "") ?? [],
  ).join("\n")
  // Session memory edits a private draft before atomically publishing summary.md.
  const destination = prompt.match(/Use the Edit tool with path: (.+)/)?.[1]?.trim()
  expect(destination).toBeDefined()
  return reply().tool("edit", {
    path: destination,
    oldString: "# Task specification",
    newString: `# Task specification\n${marker}`,
  })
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

it.live("records full mixed-history Web cost without provider work or duplicate projection", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    const session = yield* createSession({ title: "Full cost audit", agent: "general", model: {
      providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model"),
    } }).pipe(provideInstanceEffect(directory))
    const other = yield* createSession({ title: "Unrelated cost" }).pipe(provideInstanceEffect(directory))
    const legacy = (sessionID: SessionIDType, cost: number, local = false) => Effect.gen(function* () {
      const svc = yield* Session.Service
      const parent = yield* createTextMessage(sessionID, "Cost fixture")
      const message = yield* svc.updateMessage({
        id: MessageID.ascending(), sessionID, role: "assistant", parentID: parent.info.id,
        agent: "general", mode: "general", providerID: ProviderV2.ID.make("legacy"), modelID: ModelV2.ID.make("shared"),
        path: { cwd: directory, root: directory }, cost,
        tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 5, write: 6 } },
        time: { created: 1_000, completed: 2_000 }, finish: "stop",
      })
      yield* svc.updatePart({ id: PartID.ascending(), messageID: message.id, sessionID, type: "text", text: "Recorded",
        ...(local ? { metadata: { localCommandOutput: true } } : {}),
      })
      return message.id
    }).pipe(provideInstanceEffect(directory))
    yield* legacy(session.id, 0.75)
    const duplicate = yield* legacy(session.id, 9.99)
    yield* legacy(session.id, 100, true)
    yield* legacy(other.id, 999)
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
    const call = (argumentsText = "") => requestJson<{ parts: { text: string }[] }>(`/session/${session.id}/command`, {
      method: "POST", headers, body: JSON.stringify({ command: "cost", arguments: argumentsText, runtime: "v2" }),
    })
    expect((yield* call()).parts[0]!.text).toContain("Total cost:            $10.7400")
    const database = yield* Database.Service
    const eventService = yield* EventV2.Service
    yield* Effect.forEach(Array.from({ length: 62 }, (_, index) => index), (index) => Effect.gen(function* () {
      const assistantMessageID = index === 0 ? SessionMessage.ID.make(duplicate) : SessionMessage.ID.create()
      yield* eventService.publish(SessionEvent.Step.Started, {
        sessionID: SessionID.make(session.id), assistantMessageID, timestamp: DateTime.makeUnsafe(3_000 + index),
        agent: "general", model: { providerID: ProviderV2.ID.make("native"), id: ModelV2.ID.make("shared") },
      })
      yield* eventService.publish(SessionEvent.Step.Ended, {
        sessionID: SessionID.make(session.id), assistantMessageID, timestamp: DateTime.makeUnsafe(4_000 + index), finish: "stop",
        cost: index === 0 ? 0.25 : index === 61 ? 99 : 0.1,
        ...(index === 61 ? { costKnown: false, usageKnown: false } : {}),
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
      })
    }), { discard: true })
    const output = (yield* call()).parts[0]!.text
    expect(output).toContain("Total cost:            $7.0000 recorded (1 unrecorded turn)")
    expect(output).toContain("legacy/shared:")
    expect(output).toContain("native/shared:")
    expect(output).toContain("61 recorded (1 unrecorded turn) input")
    expect(output).not.toContain("9.9900")
    expect(output).not.toContain("999")
    expect((yield* call()).parts[0]!.text.split("\n")[0]).toBe(output.split("\n")[0])
    expect((yield* call("unexpected")).parts[0]!.text).toBe("Usage: /cost")
    const restored = yield* requestJson<{ data: SessionMessage.Message[] }>(
      `/api/session/${session.id}/message?order=asc&limit=200`, { headers },
    )
    const local = restored.data.filter((message) => message.type === "synthetic" && message.metadata?.localCommandOutput)
    expect(local).toHaveLength(8)
    expect(local.every((message) => message.metadata?.modelVisible === false)).toBe(true)
    expect(local.filter((message) => message.type === "synthetic" && message.text.includes("Total cost:"))).toHaveLength(3)
    expect((yield* requestJson<{ data: SessionMessage.Message[] }>(
      `/api/session/${session.id}/message?order=asc&limit=200`, { headers },
    )).data).toEqual(restored.data)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(0)
    expect(yield* llm.calls).toBe(0)
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(LayerNode.group([
    CrossSpawnSpawner.node, EventV2.node, SessionProjector.node,
  ])))),
  { timeout: 45_000 },
)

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

it.live("completes real V2 conversation library create, read, edit and trash", () => Effect.gen(function* () {
  const llm = yield* TestLLMServer
  const directory = yield* tmpdirScoped({ git: true })
  yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
  const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
  const library = yield* requestJson<{ directory: string }>("/web/workbench/library/initialize", {
    method: "POST", headers, body: JSON.stringify({}),
  })
  const session = yield* createSession({
    title: "Library conversation test", agent: "build",
    model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  }).pipe(provideInstanceEffect(directory))
  const result = (body: Record<string, unknown>, call: string) => {
    const messages = body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>
    const message = messages.findLast((entry) => entry.role === "tool" && entry.tool_call_id === call)
    return Schema.decodeUnknownSync(Workbench.Item)(JSON.parse(message?.content ?? "null"))
  }
  yield* llm.push(
    reply().tool("workspace_write", { title: "测试资料", description: "", data: { kind: "page", content: "原始正文" } }, "call_library_create"),
    ({ body }) => reply().tool("workspace_read", { id: result(body, "call_library_create").id }, "call_library_read"),
    ({ body }) => {
      const item = result(body, "call_library_read")
      return reply().tool("workspace_write", { id: item.id, expectedRevision: item.revision, title: item.title,
        description: item.description, data: { kind: "page", content: "修订正文" } }, "call_library_edit")
    },
    ({ body }) => {
      const item = result(body, "call_library_edit")
      expect(item.data).toEqual({ kind: "page", content: "修订正文" })
      return reply().tool("workspace_write", { action: "trash", id: item.id, expectedRevision: item.revision }, "call_library_trash")
    },
    ({ body }) => {
      expect(result(body, "call_library_trash").deletedAt).toBeGreaterThan(0)
      return reply().text("已将测试资料移入回收站。").stop()
    },
  )
  const messagePath = `/api/session/${session.id}/message`
  const text = "写一份测试资料，读取后修改正文，再移入回收站。"
  const admitted = yield* request(`/api/session/${session.id}/prompt`, {
    method: "POST", headers, body: JSON.stringify({ prompt: { text } }),
  })
  expect(admitted.status).toBe(200)
  yield* llm.wait(4).pipe(Effect.timeout("45 seconds"))
  const messages = yield* pollWithTimeout(
    requestJson<{ data: SessionMessage.Message[] }>(messagePath, { headers }).pipe(
      Effect.map(({ data }) => data.some((item) => item.type === "assistant" && item.time.completed &&
        item.content.some((part) => part.type === "text" && part.text === "已将测试资料移入回收站。")) ? data : undefined),
    ),
    "The V2 conversation did not finish moving the page to trash",
    "20 seconds",
  )
  expect(messages.filter((item) => item.type === "user").map((item) => item.text)).toEqual([text])
  const tools = messages.flatMap((item) => item.type === "assistant" ? item.content.flatMap((part) =>
    part.type === "tool" ? [[part.id, part.name, part.state.status]] : []) : [])
  expect(tools).toHaveLength(4)
  expect(tools).toEqual(expect.arrayContaining([
    ["call_library_create", "workspace_write", "completed"],
    ["call_library_read", "workspace_read", "completed"],
    ["call_library_edit", "workspace_write", "completed"],
    ["call_library_trash", "workspace_write", "completed"],
  ]))
  const trashed = yield* Effect.promise(() => listWorkbench(library.directory, undefined, "page", true,
    (item) => item.sourceSessionID === session.id,
  ))
  expect(trashed.items).toMatchObject([{ title: "测试资料" }])
}).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 100_000 })

it.live("waits for V2 conversation library trash approval and preserves the page on rejection", () => Effect.gen(function* () {
  const llm = yield* TestLLMServer
  const directory = yield* tmpdirScoped({ git: true })
  yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
  const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
  const library = yield* requestJson<{ directory: string }>("/web/workbench/library/initialize", {
    method: "POST", headers, body: "{}",
  })
  const item = yield* requestJson<Workbench.Item>("/web/workbench/item", {
    method: "PUT", headers: { ...headers, "x-stodex-directory": library.directory },
    body: JSON.stringify({ title: "等待批准的资料", description: "", data: { kind: "page", content: "应在拒绝后保留" } }),
  })
  const find = (trash: boolean) => Effect.promise(() => listWorkbench(library.directory, undefined, "page", trash,
    (entry) => entry.id === item.id,
  ).then(({ items }) => items[0]))
  for (const replyValue of ["reject", "once"] as const) {
    yield* llm.reset
    const callID = `call_library_trash_${replyValue}`
    yield* llm.push(
      reply().tool("workspace_write", { action: "trash", id: item.id, expectedRevision: item.revision }, callID),
      reply().text(replyValue === "once" ? "已批准移入回收站。" : "已按拒绝保留资料。").stop(),
    )
    const session = yield* createSession({
      title: "Library permission test", agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      permission: [{ permission: "*", pattern: "*", action: "allow" }, { permission: "edit", pattern: "*", action: "ask" }],
    }).pipe(provideInstanceEffect(directory))
    const permissionPath = `/api/session/${session.id}/permission`
    const prompt = yield* request(`/api/session/${session.id}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ prompt: { text: "把等待批准的资料移入回收站。" } }),
    })
    expect(prompt.status).toBe(200)
    yield* llm.wait(1).pipe(Effect.timeout("45 seconds"))
    const pending = yield* pollWithTimeout(
      requestJson<{ data: Array<{ id: string; action: string; metadata?: Record<string, unknown> }> }>(permissionPath, { headers }).pipe(
        Effect.map(({ data }) => data.find((entry) => entry.action === "edit")),
      ), "Moving the page to trash did not request approval", "20 seconds",
    )
    expect(pending.metadata).toMatchObject({ action: "trash", toolName: "workspace_write" })
    expect(yield* find(false)).toMatchObject({ id: item.id, revision: item.revision })
    expect(yield* find(true)).toBeUndefined()
    const answered = yield* request(`${permissionPath}/${pending.id}/reply`, {
      method: "POST", headers, body: JSON.stringify({ reply: replyValue }),
    })
    expect(answered.status).toBe(204)
    const settled = yield* pollWithTimeout(
      requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
        Effect.map(({ data }) => data.flatMap((message) => message.type === "assistant" ? message.content : []).find(
          (part): part is SessionMessage.AssistantTool => part.type === "tool" && part.id === callID &&
            (part.state.status === "completed" || part.state.status === "error"),
        )),
      ), "The library tool did not settle after the permission reply", "20 seconds",
    )
    expect(settled.state.status).toBe(replyValue === "once" ? "completed" : "error")
    if (replyValue === "once") {
      expect(yield* find(true)).toMatchObject({ id: item.id })
      expect(yield* find(false)).toBeUndefined()
    }
    if (replyValue === "reject") {
      expect(yield* find(false)).toMatchObject({ id: item.id, revision: item.revision })
      expect(yield* find(true)).toBeUndefined()
    }
    yield* pollWithTimeout(
      requestJson<Record<string, { type: string }>>("/session/status", { headers }).pipe(
        Effect.map((status) => status[session.id]?.type === "busy" ? undefined : true),
      ), "The library conversation did not return to idle", "20 seconds",
    )
  }
}).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 120_000 })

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
  Flag.STODEX_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

describe("session HttpApi", () => {
  it.instance("permission mode updates atomically preserve concurrent runtime Team and fork metadata", () =>
    Effect.gen(function* () {
      const directory = (yield* TestInstance).directory
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const previous = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
      process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "1"
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        if (previous === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
        else process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous
      }))
      const session = yield* createSession({ title: "permission runtime race", metadata: { keep: "initial" } })
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const held = { value: false }
      const unsubscribe = yield* events.listen(event => {
        if (held.value || event.type !== SessionV1.Event.Updated.type || !Schema.is(SessionV1.Event.Updated.data)(event.data) ||
          event.data.sessionID !== session.id || !event.data.info.metadata?.teamTaskBinding) return Effect.void
        held.value = true
        return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      })
      yield* Effect.addFinalizer(() => unsubscribe)
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const opening = yield* request(`/api/session/${session.id}/runtime/open`, { method: "POST", headers }).pipe(Effect.forkChild)
      yield* Deferred.await(entered).pipe(Effect.timeout("10 seconds"))
      const before = yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })
      expect(before.metadata?.teamTaskBinding).toBeDefined()
      expect(before.metadata?.permissionMode).toBeUndefined()
      const permission = [{ permission: "edit", pattern: "*", action: "ask", origin: "mode" }] satisfies PermissionV1.Ruleset
      const forkTranscript = { messages: [{ role: "user", content: "FORK_HISTORY_RETAINED" }], querySource: "agent:general" }
      yield* Effect.all([
        requestJson<Session.Info>(`/session/${session.id}`, {
          method: "PATCH", headers, body: JSON.stringify({ permissionMode: "auto", permission }),
        }).pipe(Effect.tap(saved => {
          expect(saved.metadata?.permissionMode).toBe("auto")
          expect(saved.metadata?.teamTaskBinding).toEqual(before.metadata?.teamTaskBinding)
          expect(saved.permission).toEqual(permission)
          return Effect.void
        })),
        updateMetadata(database, events, session.id, metadata => ({ ...metadata, forkTranscript, concurrent: "preserved" })),
      ], { concurrency: "unbounded" })
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(opening)).status).toBe(200)
      const saved = yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })
      expect(saved.metadata).toMatchObject({ keep: "initial", interactive: true, permissionMode: "auto", forkTranscript,
        concurrent: "preserved", teamTaskBinding: before.metadata?.teamTaskBinding })
      expect(saved.permission).toEqual(permission)
      expect(saved.time.updated).toBeGreaterThanOrEqual(before.time.updated)
      const rows = yield* database.db.select().from(EventTable).where(eq(EventTable.aggregate_id, session.id)).all()
      const updates = rows.filter(row => row.type === "session.updated.1" && Schema.is(SessionV1.Event.Updated.data)(row.data))
        .map(row => row.data as typeof SessionV1.Event.Updated.data.Type)
      const selected = updates.filter(row => row.info.metadata?.permissionMode === "auto")
      expect(selected.length).toBeGreaterThan(0)
      expect(selected.every(row => JSON.stringify(row.info.permission) === JSON.stringify(permission))).toBe(true)
      expect(updates.filter(row => row.info.metadata?.teamTaskBinding).every(row => row.info.metadata?.keep === "initial")).toBe(true)
    }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionProjector.node])))),
    { git: true, config: { formatter: false, lsp: false } }, 30_000,
  )

  it.instance("permission mode preserves explicit metadata replacement compatibility and updates its timestamp", () =>
    Effect.gen(function* () {
      const directory = (yield* TestInstance).directory
      const database = yield* Database.Service
      const session = yield* createSession({ title: "permission replacement compatibility", metadata: { remove: true } })
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      const permission = [{ permission: "edit", pattern: "*", action: "deny", origin: "mode" }] satisfies PermissionV1.Ruleset
      const call = (body: unknown) => requestJson<Session.Info>(`/session/${session.id}`, { method: "PATCH", headers, body: JSON.stringify(body) })
      const combined = yield* call({ metadata: { replace: true, permissionMode: "default" }, permissionMode: "plan", permission })
      expect(combined.metadata).toEqual({ replace: true, permissionMode: "plan" })
      expect(combined.permission).toEqual(permission)
      yield* database.db.update(SessionTable).set({ time_updated: 1 }).where(eq(SessionTable.id, session.id)).run()
      const repeated = yield* call({ permissionMode: "plan", permission })
      expect(repeated.time.updated).toBeGreaterThan(1)
      expect(repeated.metadata).toEqual(combined.metadata)
      const modeOnly = yield* call({ permissionMode: "default" })
      expect(modeOnly.permission).toEqual(permission)
      expect(modeOnly.metadata).toEqual({ replace: true, permissionMode: "default" })
      const legacy = yield* call({ metadata: { legacy: true }, permission: [] })
      expect(legacy.metadata).toEqual({ legacy: true })
      expect(legacy.permission).toEqual([])
      const invalid = yield* request(`/session/${session.id}`, { method: "PATCH", headers, body: JSON.stringify({ permissionMode: "invalid-mode" }) })
      expect(invalid.status).toBe(400)
      expect((yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })).metadata).toEqual({ legacy: true })
    }), { git: true, config: { formatter: false, lsp: false } }, 30_000,
  )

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
        headers: { "x-stodex-directory": test.directory },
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
        headers: { "x-stodex-directory": test.directory },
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
        headers: { "x-stodex-directory": test.directory },
      })
      expect(result.find((row) => row.sessionID === mixed.id)?.prompt).toBe("Canonical first prompt")
      expect(result.find((row) => row.sessionID === large.id)?.prompt).toHaveLength(256)
      expect(JSON.stringify(result).length).toBeLessThan(1_000)
      const other = yield* tmpdirScoped({ git: true })
      expect(yield* requestJson(SessionPaths.recentActivity, { headers: { "x-stodex-directory": other } })).toEqual([])
    }),
  )

  it.instance("forwards lightweight session listing and keeps full reads authoritative", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const metadata = { claudeTag: "keep", permissionMode: "auto", forkTranscript: { messages: ["history".repeat(50_000)] } }
      const created = yield* createSession({ title: "fork metadata", metadata })
      const headers = { "x-stodex-directory": test.directory }
      const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?includeForkTranscript=false`, { headers })
      expect(listed.find((session) => session.id === created.id)?.metadata).toEqual({ claudeTag: "keep", permissionMode: "auto" })
      expect(JSON.stringify(listed).length).toBeLessThan(2_000)
      const full = yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: created.id }), { headers })
      expect(full.metadata).toEqual(metadata)
      const unabridged = yield* requestJson<Session.Info[]>(SessionPaths.list, { headers })
      expect(unabridged.find((session) => session.id === created.id)?.metadata).toEqual(metadata)
    }),
  )

  it.instance("forwards lightweight children without changing full child-session reads", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const parent = yield* createSession({ title: "parent" })
      const metadata = {
        claudeTag: "keep",
        permissionMode: "auto",
        staticWorkflow: { executionID: "keep-run" },
        forkTranscript: { querySource: "agent:builtin:general", messages: ["history".repeat(50_000)] },
      }
      const child = yield* createSession({ parentID: parent.id, title: "fork metadata", metadata })
      const headers = { "x-stodex-directory": test.directory }
      const children = pathFor(SessionPaths.children, { sessionID: parent.id })
      const compact = yield* requestJson<Session.Info[]>(`${children}?includeForkTranscript=false`, { headers })
      expect(compact).toHaveLength(1)
      expect(compact[0]?.id).toBe(child.id)
      expect(compact[0]?.metadata).toEqual({ claudeTag: "keep", permissionMode: "auto", staticWorkflow: { executionID: "keep-run" }, forkTranscript: { querySource: "agent:builtin:general" } })
      expect(JSON.stringify(compact).length).toBeLessThan(2_000)
      expect((yield* requestJson<Session.Info[]>(children, { headers }))[0]?.metadata).toEqual(metadata)
      expect((yield* requestJson<Session.Info[]>(`${children}?includeForkTranscript=true`, { headers }))[0]?.metadata).toEqual(metadata)
      expect((yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: child.id }), { headers })).metadata).toEqual(metadata)
      expect((yield* request(`${children}?includeForkTranscript=invalid`, { headers })).status).toBe(400)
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
        const headers = { "x-stodex-directory": test.directory }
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
        const headers = { "x-stodex-directory": test.directory }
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
        const headers = { "content-type": "application/json", "x-stodex-directory": directory }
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
        const headers = { "x-stodex-directory": test.directory }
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
        const headers = { "x-stodex-directory": test.directory }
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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
      const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
      const headers = { "x-stodex-directory": test.directory }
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
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
      expect(interrupted.status).toBe(200)
      expect(yield* interrupted.json).toEqual({ cancelled: [] })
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
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
    yield* llm.text("The background permission interaction has ended.")
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
    expect(interrupted.status).toBe(200)
    expect(yield* interrupted.json).toEqual({ cancelled: [] })
    yield* Fiber.await(running).pipe(
      Effect.timeout("2 seconds"), Effect.mapError(error => new Error("Interrupted parent did not settle", { cause: error })),
    )
    const pending = yield* requestJson<{ data: unknown[] }>(`/api/session/${child.id}/permission`, { headers })
    expect(pending.data).toEqual([])
    // The queued interaction snapshot may report once after the interrupted turn.
    yield* llm.wait(3).pipe(Effect.timeout("10 seconds"))
    const status = yield* pollWithTimeout(
      requestJson<Record<string, { type: string }>>("/session/status", { headers }).pipe(
        Effect.map((status) => status[session.id]?.type === "busy" || status[child.id]?.type === "busy" ? undefined : status),
      ), "Interrupted sessions did not settle after the interaction report", "10 seconds",
    )
    expect(status[session.id]?.type ?? "idle").toBe("idle")
    expect(status[child.id]?.type ?? "idle").toBe("idle")
    expect(yield* llm.calls).toBe(3)
    expect(JSON.stringify((yield* llm.inputs).at(-1))).toContain("This is a background Workflow event")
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
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
          const headers = { "x-stodex-directory": directory, "content-type": "application/json", ...(interactive ? { "x-stodex-interactive": "true" } : {}) }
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

  for (const command of ["init", "background-audit", "background-skill"]) it.live(
    `admits background ${command} through the existing command expansion without waiting for its model`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* llm.hold("BACKGROUND_COMMAND_DONE", release.promise)
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      yield* Effect.promise(async () => {
        const file = Bun.file(path.join(directory, "stodex.json"))
        await Bun.write(file, JSON.stringify({
          ...await file.json(),
          command: { "background-audit": { template: "BACKGROUND_AUDIT $ARGUMENTS" } },
        }))
        await Bun.write(path.join(directory, ".stodex", "skills", "background-skill", "SKILL.md"),
          "---\nname: background-skill\ndescription: Background command regression\n---\nBACKGROUND_SKILL $ARGUMENTS")
      })
      const session = yield* createSession({
        title: "Background command admission", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      }).pipe(provideInstanceEffect(directory))
      const headers = {
        "x-stodex-directory": directory, "content-type": "application/json",
        "x-stodex-interactive": "true", "x-stodex-background-dispatch": "true",
      }
      const messageID = MessageID.ascending()
      const body = JSON.stringify({ command, arguments: "REQUEST_ARGUMENT", messageID, runtime: "v2" })
      const send = () => request(`/session/${session.id}/command`, { method: "POST", headers, body })
      const response = yield* send().pipe(Effect.timeout("10 seconds"))
      expect(response.status).toBe(200)
      expect(yield* responseJson(response)).toMatchObject({ info: { id: messageID, role: "user" } })
      yield* llm.wait(1)
      const database = yield* Database.Service
      const admitted = yield* database.db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)
      expect(admitted).toHaveLength(1)
      const expected = command === "init" ? "Please analyze this codebase" : command === "background-audit" ? "BACKGROUND_AUDIT" : "BACKGROUND_SKILL"
      expect(admitted[0]?.prompt.text).toContain(expected)
      expect(admitted[0]?.prompt.text).toContain("REQUEST_ARGUMENT")
      expect(admitted[0]?.prompt.text).not.toStartWith(`/${command}`)
      expect(admitted[0]?.prompt.execution?.interactive).toBe(true)
      if (command === "background-skill") expect(admitted[0]?.prompt.text).toContain("Base directory for this skill:")
      expect((yield* send()).status).toBe(200)
      expect(yield* llm.calls).toBe(1)
      release.resolve()
      yield* pollWithTimeout(requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(
        Effect.map(value => JSON.stringify(value).includes("BACKGROUND_COMMAND_DONE") ? value : undefined),
      ), "Background command did not finish", "10 seconds")
      expect((yield* send()).status).toBe(200)
      yield* Effect.sleep("100 millis")
      expect(yield* llm.calls).toBe(1)
      expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(1)
      if (command === "background-skill") {
        yield* Effect.promise(() => Bun.write(path.join(directory, ".stodex", "skill-settings.json"), JSON.stringify({ "background-skill": "off" })))
        const disabled = yield* request(`/session/${session.id}/command`, {
          method: "POST", headers,
          body: JSON.stringify({ command, arguments: "", messageID: MessageID.ascending(), runtime: "v2" }),
        })
        expect(disabled.status).toBeGreaterThanOrEqual(400)
        expect(yield* llm.calls).toBe(1)
        expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(1)
      }
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 45_000 },
  )


  it.live("coalesces background command expansion across concurrent HTTP cancellation and durable retries", () => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const release = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
    yield* llm.hold("COMMAND_RETRY_DONE", release.promise)
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    const counter = path.join(directory, "command-count.txt")
    const gate = path.join(directory, "release-command")
    const script = path.join(directory, "slow-command.js")
    yield* Effect.promise(async () => {
      await Bun.write(script, `import { appendFileSync, existsSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(counter)}, 'called\\n');\nwhile (!existsSync(${JSON.stringify(gate)})) await Bun.sleep(20);\nconsole.log('EXPANDED_' + readFileSync(${JSON.stringify(counter)}, 'utf8'));`)
      const file = Bun.file(path.join(directory, "stodex.json"))
      await Bun.write(file, JSON.stringify({ ...await file.json(), command: { slow: { template: `!\`bun "${script}"\` $ARGUMENTS` } } }))
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => Bun.write(gate, "release")))
    const session = yield* createSession({ title: "Background retry", agent: "general", model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") } }).pipe(provideInstanceEffect(directory))
    const headers = { "x-stodex-directory": directory, "content-type": "application/json", "x-stodex-interactive": "true", "x-stodex-background-dispatch": "true" }
    const messageID = MessageID.ascending()
    const origin = new URL((yield* request("/global/health")).request.url).origin
    const send = (argumentsText = "ORIGINAL", signal?: AbortSignal) => fetch(`${origin}/session/${session.id}/command`, { method: "POST", headers, signal, body: JSON.stringify({ command: "slow", arguments: argumentsText, messageID, runtime: "v2" }) })
    const first = send("ORIGINAL", AbortSignal.timeout(15_000)).then(() => false, () => true)
    yield* pollWithTimeout(Effect.promise(() => Bun.file(counter).exists()).pipe(Effect.map(exists => exists || undefined)), "Template did not start", "10 seconds")
    const concurrent = send()
    expect(yield* Effect.promise(() => first)).toBe(true)
    const retry = send()
    expect((yield* Effect.promise(() => send("CHANGED"))).status).toBeGreaterThanOrEqual(400)
    expect(yield* Effect.promise(() => Bun.file(counter).text())).toBe("called\n")
    yield* Effect.promise(() => Bun.write(gate, "release"))
    expect((yield* Effect.promise(() => concurrent)).status).toBe(200)
    expect((yield* Effect.promise(() => retry)).status).toBe(200)
    yield* llm.wait(1).pipe(Effect.timeout("10 seconds"))
    expect((yield* Effect.promise(() => send())).status).toBe(200)
    expect((yield* Effect.promise(() => send("CHANGED"))).status).toBeGreaterThanOrEqual(400)
    expect(yield* Effect.promise(() => Bun.file(counter).text())).toBe("called\n")
    const database = yield* Database.Service
    const rows = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.prompt.text).toContain("EXPANDED_called")
    expect(rows[0]?.prompt.text).toContain("ORIGINAL")
    expect(yield* llm.calls).toBe(1)
    release.resolve()
    yield* pollWithTimeout(requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers }).pipe(Effect.map(value => JSON.stringify(value).includes("COMMAND_RETRY_DONE") ? value : undefined)), "Command did not finish", "10 seconds")
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 60_000 })

  it.live("stopping a background command cancels its shell tree and never re-expands an uncertain request", () => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    const counter = path.join(directory, "stop-count.txt")
    const gate = path.join(directory, "release-stopped")
    const finished = path.join(directory, "finished-command")
    const script = path.join(directory, "stopped-command.js")
    yield* Effect.promise(async () => {
      await Bun.write(script, `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(counter)}, 'called\\n');\nwhile (!existsSync(${JSON.stringify(gate)})) await Bun.sleep(20);\nwriteFileSync(${JSON.stringify(finished)}, 'finished'); console.log('STOPPED_COMMAND');`)
      const file = Bun.file(path.join(directory, "stodex.json"))
      await Bun.write(file, JSON.stringify({ ...await file.json(), command: { slow: { template: `!\`bun "${script}"\`` } } }))
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => Bun.write(gate, "release")))
    const headers = { "x-stodex-directory": directory, "content-type": "application/json", "x-stodex-interactive": "true", "x-stodex-background-dispatch": "true" }
    const session = (yield* requestJson<{ data: { id: SessionIDType } }>("/api/session", {
      method: "POST", headers,
      body: JSON.stringify({ title: "Stop command", location: { directory }, agent: "general", model: { providerID: "test", id: "test-model" } }),
    })).data
    const messageID = MessageID.ascending()
    const origin = new URL((yield* request("/global/health")).request.url).origin
    const send = (signal?: AbortSignal) => fetch(`${origin}/session/${session.id}/command`, { method: "POST", headers, signal, body: JSON.stringify({ command: "slow", arguments: "", messageID, runtime: "v2" }) })
    const first = send(AbortSignal.timeout(30_000)).then(async response => {
      await response.text()
      return response.status
    }, () => 499)
    yield* pollWithTimeout(Effect.promise(() => Bun.file(counter).exists()).pipe(Effect.map(exists => exists || undefined)), "Template did not start", "10 seconds")
    const close = yield* Effect.promise(() => fetch(`${origin}/api/session/${session.id}/runtime/close?force=true`, { method: "POST", headers, body: "{}" }))
    expect(close.status).toBe(200)
    yield* Effect.promise(() => close.text())
    expect(yield* Effect.promise(() => first)).toBeGreaterThanOrEqual(400)
    yield* Effect.promise(() => Bun.write(gate, "release"))
    yield* Effect.sleep("200 millis")
    expect(yield* Effect.promise(() => Bun.file(finished).exists())).toBe(false)
    expect(yield* Effect.promise(() => Bun.file(counter).text())).toBe("called\n")
    const repeated = yield* Effect.promise(() => send())
    expect(repeated.status).toBeGreaterThanOrEqual(400)
    yield* Effect.promise(() => repeated.text())
    expect(yield* Effect.promise(() => Bun.file(counter).text())).toBe("called\n")
    const database = yield* Database.Service
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(0)
    expect(yield* llm.calls).toBe(0)
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 45_000 })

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
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      if (mixed) yield* requestJson(`/session/${session.id}/command`, {
        method: "POST", headers, body: JSON.stringify({ command: "lm", arguments: "", runtime: "v2" }),
      })
      const notes = path.join(
        Global.Path.config,
        "projects",
        directory.replace(/[^a-zA-Z0-9]/g, "-"),
        session.id,
        "session-memory",
        "summary.md",
      )
      yield* llm.push((hit) => summaryEdit(hit.body, "LEGACY_SUMMARY_SAVED"))
      yield* llm.text("Summary reviewed")
      const result = yield* requestJson(`/session/${session.id}/command`, {
        method: "POST", headers, body: JSON.stringify({ command: "summary", arguments: "", runtime: "v2" }),
      })
      expect(JSON.stringify(result)).not.toContain("No messages to summarize")
      expect(JSON.stringify(result)).not.toContain("Failed to generate")
      expect(yield* Effect.promise(() => Bun.file(notes).text())).toContain("LEGACY_SUMMARY_SAVED")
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
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
          const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
            yield* llm.push((hit) => summaryEdit(hit.body, "V2_FORCED_SUMMARY"))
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

  for (const command of [
    "lm",
    "local-memory",
    "summary",
    "skills",
    "skill",
    "doctor",
    "reload-plugins",
    "btw",
    "cost",
  ] as const)
    it.instance(
      `restores local ${command} command output without a provider turn`,
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const session = yield* createSession({
            title: "Local memory",
            agent: "general",
            model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("model") },
          })
          const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
          if (command === "reload-plugins") {
            const before = yield* requestJson<{ name: string }[]>("/command", { headers })
            expect(before.some((item) => item.name === "web-reload-check")).toBe(false)
            yield* Effect.promise(async () => {
              const file = Bun.file(path.join(test.directory, "stodex.json"))
              const config = (await file.exists()) ? await file.json() : {}
              await Bun.write(
                file,
                JSON.stringify({
                  ...config,
                  command: { ...config.command, "web-reload-check": { template: "WEB_RELOAD_CHECK" } },
                }),
              )
            })
          }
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
          if (command === "doctor") {
            expect(output.parts[0]?.text).toContain("Stodex ")
            expect(output.parts[0]?.text).toContain("Ripgrep:")
            const diagnostics = yield* requestJson<{ version: string; installationPath: string }>("/config/doctor", {
              headers,
            })
            expect(output.parts[0]?.text).toContain(diagnostics.version)
            expect(output.parts[0]?.text).toContain(diagnostics.installationPath)
          }
          if (command === "reload-plugins") {
            expect(output.parts[0]?.text).toContain("Reloaded configured plugins")
            const refreshed = yield* requestJson<{ name: string; template: string }[]>("/command", { headers })
            expect(refreshed.find((item) => item.name === "web-reload-check")?.template).toBe("WEB_RELOAD_CHECK")
            const current = yield* requestJson<{ data: { name: string; template: string }[] }>("/api/command", {
              headers,
            })
            expect(current.data.find((item) => item.name === "web-reload-check")?.template).toBe("WEB_RELOAD_CHECK")
          }
        if (command === "btw") expect(output.parts[0]?.text).toBe("Usage: /btw <your question>")
        if (command === "cost") {
          expect(output.parts[0]?.text).toContain("No model usage recorded")
          expect(output.parts[0]?.text).toContain("Total cost:            $0.0000")
        }
          if (command === "skills" || command === "skill") {
            expect(output.parts[0]?.text).toContain("**Skills**")
            expect(output.parts[0]?.text).toContain("`ultracode`")
            expect(restored.data[1]?.metadata?.localCommandOutput).toBe(true)
            const listed = yield* requestJson<{ data: { name: string; content: string }[] }>("/api/skill", { headers })
            const legacy = yield* requestJson<{ name: string; content: string }[]>("/skill", { headers })
            expect(listed.data.map((item) => item.name).sort()).toEqual(legacy.map((item) => item.name).sort())
            expect(listed.data.find((item) => item.name === "ultracode")?.content).toBe(
              legacy.find((item) => item.name === "ultracode")?.content,
            )
            const reloaded = yield* requestJson<{ data: SessionMessage.Message[] }>(
              `/api/session/${session.id}/message?order=asc`,
              { headers },
            )
            expect(reloaded.data).toEqual(restored.data)
          }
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
          const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
                body: JSON.stringify({ action: "kill", runId: run.runId, sessionID: session.id }),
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

  for (const stop of [false, true]) it.live(
    `Dynamic Workflow provider limit wait ${stop ? "can be stopped" : "continues after reset"}`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.tool("workflow", { script: 'return await agent("LIMITED_CHILD", { agentType: "general" })', title: "quota-wait" })
      yield* llm.error(429, { error: { message: "Rate limit reached, retry after reset", type: "rate_limit_error" } })
      if (!stop) yield* llm.text("RECOVERED_AFTER_LIMIT")
      yield* llm.text("LIMIT_NOTIFICATION")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const session = yield* createSession({
        title: "Quota host", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Start quota workflow" } }) })
      const child = yield* pollWithTimeout(
        requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers }).pipe(Effect.map((children) => children[0])),
        "Quota child missing", "20 seconds",
      )
      const database = yield* Database.Service
      const retry = yield* pollWithTimeout(database.db.select().from(EventTable).where(eq(EventTable.aggregate_id, child.id)).all().pipe(
        Effect.orDie, Effect.map((events) => events.find((event) => event.type === "session.next.retried.1")),
      ), "Provider wait did not reach durable session events", "20 seconds")
      expect(retry.data.attempt).toBe(1)
      expect(retry.data.delayMs).toBeGreaterThan(0)
      const state = requestJson<{ runs: { runId: string; status: string; returnValue?: unknown }[] }>("/experimental/dynamic-workflow/state", { headers })
      const run = (yield* state).runs[0]!
      if (stop) {
        expect(run.status).toBe("running")
        expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "kill", runId: run.runId, sessionID: session.id }) })).toMatchObject({ ok: true })
      }
      const result = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find((run) => run.status !== "running"))), "Quota workflow did not settle", "20 seconds")
      expect(result.status).toBe(stop ? "killed" : "completed")
      if (!stop) expect(JSON.stringify(result.returnValue)).toContain("RECOVERED_AFTER_LIMIT")
      expect(yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })).toHaveLength(1)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  for (const mode of ["shared", "worktree", "worktree-early-stop"] as const) it.live(
    `resumes and reruns a terminated Dynamic Workflow through the native V2 panel boundary (${mode})`,
    () => Effect.gen(function* () {
      const isolation = mode === "shared" ? undefined : "worktree"
      const llm = yield* TestLLMServer
      yield* llm.tool("workflow", { script: 'return await agent(args.task, { agentType: "general", maxTokens: 128, isolation: args.isolation })', args: { task: "PANEL_CHILD", isolation }, title: "panel-relaunch" })
      yield* llm.text("ORIGINAL_RESULT")
      yield* llm.text("ORIGINAL_NOTIFICATION")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const session = yield* createSession({
        title: "Panel host", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Launch" } }) })
      const state = requestJson<{ runs: { runId: string; status: string; returnValue?: unknown; hostSessionID: string }[] }>("/experimental/dynamic-workflow/state", { headers })
      const original = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find((run) => run.status !== "running"))), "Original workflow missing", "40 seconds")
      expect(original).toMatchObject({ status: "completed" })
      expect(JSON.stringify(original.returnValue)).toContain("ORIGINAL_RESULT")
      if (isolation) {
        const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
        expect(children).toHaveLength(1)
        expect(children[0]!.metadata?.taskIsolation).toMatchObject({ phase: "removed", origin: { directory } })
      }
      const launch = (mode: string, sessionID = session.id) => requestJson<{ ok: boolean; runId?: string; reason?: string }>("/experimental/dynamic-workflow/relaunch", {
        method: "POST", headers, body: JSON.stringify({ runId: original.runId, sessionID, mode }),
      })
      const other = yield* createSession({ title: "Other host" }).pipe(provideInstanceEffect(directory))
      expect((yield* launch("resume", other.id)).ok).toBe(false)
      const save = (sessionID: string) => requestJson<{ ok: boolean; reason?: string }>(
        "/experimental/dynamic-workflow/save",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ runId: original.runId, sessionID, name: "saved-original", scope: "project" }),
        },
      )
      expect(yield* save(other.id)).toMatchObject({ ok: false, reason: "Workflow was not found in this session" })
      expect(yield* save(session.id)).toMatchObject({ ok: true })
      yield* request(`/session/${session.id}`, { method: "PATCH", headers, body: JSON.stringify({
        permission: [],
      }) })
      const approve = (reply: "always" | "reject") => Effect.gen(function* () {
        const requestFiber = yield* launch("resume").pipe(Effect.forkChild)
        const approval = yield* pollWithTimeout(
          requestJson<{ data: { id: string; action: string; metadata: Record<string, unknown> }[] }>(`/api/session/${session.id}/permission`, { headers }).pipe(
            Effect.map(({ data }) => data.find((item) => item.action === "workflow.start")),
          ), "Panel launch approval missing", "15 seconds",
        )
        expect(approval.metadata).toMatchObject({ dynamicWorkflow: true, approvalSessionID: session.id })
        expect((yield* launch("rerun")).ok).toBe(false)
        yield* request(`/api/session/${session.id}/permission/${approval.id}/reply`, { method: "POST", headers, body: JSON.stringify({ reply }) })
        return yield* Fiber.join(requestFiber)
      })
      expect((yield* approve("reject")).ok).toBe(false)
      const resumed = yield* approve("always")
      expect(resumed).toMatchObject({ ok: true, runId: original.runId })
      yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find((run) => run.runId === original.runId && run.status === "completed"))), "Resume did not complete", "20 seconds")
      expect(yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })).toHaveLength(1)
      // Completion inputs are durable and unique even when the run ID is reused.
      const database = yield* Database.Service
      const notifications = yield* pollWithTimeout(
        database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(
          Effect.orDie,
          Effect.map((rows) => rows.filter((row) => row.prompt.text.includes(`<task-id>${original.runId}</task-id>`) && row.prompt.text.includes("<task-type>local_workflow</task-type>"))),
          Effect.map((rows) => rows.length >= 2 ? rows : undefined),
        ), "Resume completion notification missing", "15 seconds",
      )
      expect(notifications).toHaveLength(2)
      // The main host may consume its notification asynchronously; wait before supplying the next child reply.
      yield* pollWithTimeout(requestJson<Record<string, { type: string }>>("/session/status", { headers }).pipe(Effect.map((status) => status[session.id]?.type !== "busy" ? true : undefined)), "Host still busy", "20 seconds")
      yield* llm.text("RERUN_RESULT")
      // The session-scoped approval also admits reruns; no persisted allow rule is added.
      const rerun = yield* launch("rerun")
      expect(rerun.ok).toBe(true)
      expect(rerun.runId).not.toBe(original.runId)
      const final = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find((run) => run.runId === rerun.runId && run.status !== "running"))), "Rerun did not complete", "20 seconds")
      expect(final).toMatchObject({ status: "completed", hostSessionID: session.id })
      expect(JSON.stringify(final.returnValue)).toContain("RERUN_RESULT")
      expect(yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })).toHaveLength(2)
      yield* pollWithTimeout(requestJson<Record<string, { type: string }>>("/session/status", { headers }).pipe(Effect.map((status) => status[session.id]?.type !== "busy" ? true : undefined)), "Host still busy after rerun", "20 seconds")
      yield* llm.toolHang("read", '{"path":')
      const stopping = yield* launch("rerun")
      expect(stopping.ok).toBe(true)
      const runningChild = yield* pollWithTimeout(requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers }).pipe(
        Effect.map((children) => children.length === 3 ? children.find((child) => child.metadata?.dynamicWorkflow && typeof child.metadata.dynamicWorkflow === "object" && "workflowID" in child.metadata.dynamicWorkflow && child.metadata.dynamicWorkflow.workflowID === stopping.runId) : undefined),
      ), "Rerun child was not created", "15 seconds")
      if (mode !== "worktree-early-stop") yield* pollWithTimeout(requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${runningChild.id}/message`, { headers }).pipe(
        Effect.map(({ data }) => data.some((message) => message.type === "assistant") ? true : undefined)), "Isolated child provider did not start", "20 seconds")
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "kill", runId: stopping.runId, sessionID: other.id }) })).toMatchObject({ ok: false, reason: "Workflow belongs to another session" })
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "kill", runId: stopping.runId, sessionID: session.id }) })).toMatchObject({ ok: true })
      const stopped = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find((run) => run.runId === stopping.runId && run.status !== "running"))), "Rerun did not stop", "15 seconds")
      expect(stopped.status).toBe("killed")
      yield* request(`/session/${session.id}`, { method: "PATCH", headers, body: JSON.stringify({
        permission: [{ permission: "workflow.start", pattern: "*", action: "deny" }],
      }) })
      expect((yield* launch("resume")).ok).toBe(false)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  for (const isolation of [undefined, "worktree"] as const) it.live(
    `restarts a V2 Dynamic Workflow child through the HTTP control boundary (${isolation ?? "shared"})`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.tool("workflow", { script: 'return await agent("RESTART_CHILD", { agentType: "general", maxTokens: 128, isolation: args.isolation })', args: { isolation }, title: "Restart integration" })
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
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Run the restart test" } }) })
      yield* llm.wait(2)
      const state = requestJson<{ runs: { runId: string; status: string; returnValue?: unknown }[] }>("/experimental/dynamic-workflow/state", { headers })
      const run = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs[0])), "Workflow missing", "15 seconds")
      const oldChild = (yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers }))[0]!
      yield* pollWithTimeout(requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${oldChild.id}/message`, { headers }).pipe(
        Effect.map(({ data }) => data.some((message) => message.type === "assistant") ? true : undefined)), "Child did not start", "10 seconds")
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "restart_agent", runId: run.runId, agentId: 0, sessionID: session.id }) })).toMatchObject({ ok: true })
      const finished = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs[0]?.status === "completed" ? runs[0] : undefined)), "Restarted workflow did not complete", "20 seconds")
      expect(finished.returnValue).toBe("REPLACEMENT_RESULT")
      const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
      expect(children).toHaveLength(2)
      if (isolation) {
        const placements = children.map((child) => child.metadata?.taskIsolation)
        placements.forEach((placement) => expect(placement).toMatchObject({ phase: "removed" }))
        expect(new Set(placements.map((placement) => JSON.stringify(placement))).size).toBe(2)
      }
      const old = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${oldChild.id}/message`, { headers })
      expect(old.data.some((message) => message.type === "assistant" && message.error?.message.includes("interrupted"))).toBe(true)
      expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "restart_agent", runId: run.runId, agentId: 0, sessionID: session.id }) })).toMatchObject({ ok: false })
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  for (const scenario of ["dirty", "dirty-cancel", "source", "deny", "non-git", "hook-failed"] as const) it.live(
    `Dynamic Workflow worktree uses actual filesystem and permission boundaries: ${scenario}`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({ git: scenario !== "non-git" })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      if (scenario === "hook-failed") yield* Effect.promise(async () => {
        const file = Bun.file(path.join(directory, "stodex.json"))
        await Bun.write(file, JSON.stringify({ ...await file.json(), hooks: {
          WorktreeCreate: [{ hooks: [{ type: "command", command: 'node -e "process.exit(1)"' }] }],
        } }))
      })
      yield* llm.tool("workflow", {
        script: 'return await agent("ISOLATED_CHILD", { agentType: "general", isolation: "worktree" })',
        title: "isolated-write",
      })
      if (scenario !== "non-git" && scenario !== "hook-failed") {
        yield* llm.tool("write", {
          path: scenario === "source" ? path.join(directory, "result.txt") : "result.txt",
          content: "ISOLATED_CONTENT",
        })
        if (scenario === "dirty-cancel") yield* llm.hang
        if (scenario !== "dirty-cancel") yield* llm.text("ISOLATED_RESULT")
      }
      yield* llm.text("WORKFLOW_NOTIFICATION")
      const session = yield* createSession({
        title: "Worktree host", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [
          { permission: "workflow.start", pattern: "*", action: "allow" },
          { permission: "edit", pattern: "*", action: scenario === "deny" ? "deny" : "allow" },
        ],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Launch" } }) })
      if (scenario === "dirty-cancel") {
        yield* llm.wait(3)
        const state = yield* requestJson<{ runs: { runId: string }[] }>("/experimental/dynamic-workflow/state", { headers })
        expect(yield* requestJson("/experimental/dynamic-workflow/control", { method: "POST", headers, body: JSON.stringify({ action: "kill", runId: state.runs[0]!.runId, sessionID: session.id }) })).toMatchObject({ ok: true })
      }
      const finished = yield* pollWithTimeout(
        requestJson<{ runs: { status: string; error?: string; returnValue?: unknown }[] }>("/experimental/dynamic-workflow/state", { headers }).pipe(
          Effect.map(({ runs }) => runs.find((run) => run.status !== "running")),
        ), "Worktree workflow did not settle", "40 seconds",
      )
      const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, "result.txt")).exists())).toBe(false)
      if (scenario === "non-git" || scenario === "hook-failed") {
        expect(finished.status).toBe("failed")
        expect(finished.error).toContain("worktree-failed")
        expect(children).toHaveLength(0)
        return
      }
      expect(finished).toMatchObject(scenario === "dirty-cancel" ? { status: "killed" } : { status: "completed", returnValue: "ISOLATED_RESULT" })
      expect(children).toHaveLength(1)
      const placement = children[0]!.metadata?.taskIsolation
      expect(placement).toMatchObject({ phase: scenario === "dirty" || scenario === "dirty-cancel" ? "active" : "removed", origin: { directory } })
      const tree = placement && typeof placement === "object" && "directory" in placement ? String(placement.directory) : ""
      expect(tree).not.toBe(directory)
      expect(tree.length).toBeGreaterThan(0)
      if (scenario === "dirty" || scenario === "dirty-cancel") {
        expect(yield* Effect.promise(() => Bun.file(path.join(tree, "result.txt")).text())).toBe("ISOLATED_CONTENT")
        const worktrees = yield* Effect.promise(async () => {
          const git = Bun.spawn(["git", "-C", directory, "worktree", "list", "--porcelain"], { stdout: "pipe", stderr: "pipe" })
          const output = await new Response(git.stdout).text()
          expect(await git.exited).toBe(0)
          return output
        })
        expect(worktrees.replaceAll("\\", "/")).toContain(tree.replaceAll("\\", "/"))
        expect(worktrees).not.toContain("locked")
        // The product deliberately retains changed work; only this fixture owns deletion.
        yield* Effect.promise(async () => {
          const git = Bun.spawn(["git", "-C", directory, "worktree", "remove", "--force", tree], { stdout: "pipe", stderr: "pipe" })
          expect(await git.exited).toBe(0)
        })
      }
      if (scenario === "source" || scenario === "deny") {
        const transcript = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${children[0]!.id}/message`, { headers })
        expect(JSON.stringify(transcript.data)).toContain(scenario === "source" ? "original checkout" : "Unknown tool: write")
      }
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  it.live("concurrent Dynamic Workflow agents own distinct locked worktrees", () => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const directory = yield* tmpdirScoped({ git: true })
    yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
    yield* llm.tool("workflow", {
      script: 'return await Promise.all(args.tasks.map(task => agent(task, { agentType: "general", isolation: "worktree" })))',
      args: { tasks: ["ISOLATED_ALPHA", "ISOLATED_BETA"] }, title: "parallel-isolation", maxConcurrency: 2,
    })
    const barrier = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => barrier.resolve()))
    for (const label of ["ISOLATED_ALPHA", "ISOLATED_BETA"]) {
      const match = (hit: { body: Record<string, unknown> }) => {
        const messages = hit.body.messages
        return Array.isArray(messages) && JSON.stringify(messages.findLast((message) => message?.role === "user")?.content).includes(label)
      }
      yield* llm.pushMatch(match, reply().wait(barrier.promise).tool("write", { path: "parallel.txt", content: label }))
      yield* llm.textMatch(match, `${label}_DONE`)
    }
    yield* llm.text("PARALLEL_NOTIFICATION")
    const session = yield* createSession({
      title: "Parallel host", agent: "general",
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }, { permission: "edit", pattern: "*", action: "allow" }],
    }).pipe(provideInstanceEffect(directory))
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
    yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Launch" } }) })
    yield* llm.wait(3)
    const children = yield* requestJson<SessionV1.SessionInfo[]>(`/session/${session.id}/children`, { headers })
    expect(children).toHaveLength(2)
    expect(new Set(children.map((child) => child.directory)).size).toBe(2)
    for (const child of children) {
      expect(child.directory).not.toBe(directory)
      expect(yield* Effect.promise(() => Bun.file(path.join(child.directory, ".git")).exists())).toBe(true)
    }
    const before = yield* Effect.promise(async () => {
      const git = Bun.spawn(["git", "-C", directory, "worktree", "list", "--porcelain"], { stdout: "pipe", stderr: "pipe" })
      const text = await new Response(git.stdout).text()
      expect(await git.exited).toBe(0)
      return text
    })
    children.forEach((child) => expect(before).toContain(`locked stodex:${child.id}:`))
    barrier.resolve()
    const finished = yield* pollWithTimeout(requestJson<{ runs: { status: string; returnValue?: unknown }[] }>("/experimental/dynamic-workflow/state", { headers }).pipe(
      Effect.map(({ runs }) => runs.find((run) => run.status !== "running")),
    ), "Parallel workflow did not settle", "40 seconds")
    expect(finished).toMatchObject({ status: "completed", returnValue: ["ISOLATED_ALPHA_DONE", "ISOLATED_BETA_DONE"] })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, "parallel.txt")).exists())).toBe(false)
    const contents = yield* Effect.promise(() => Promise.all(children.map((child) => Bun.file(path.join(child.directory, "parallel.txt")).text())))
    expect(contents.sort()).toEqual(["ISOLATED_ALPHA", "ISOLATED_BETA"])
    yield* Effect.promise(async () => {
      for (const child of children) {
        const git = Bun.spawn(["git", "-C", directory, "worktree", "remove", "--force", child.directory], { stdout: "pipe", stderr: "pipe" })
        expect(await git.exited).toBe(0)
      }
    })
  }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))), { timeout: 90_000 })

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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        yield* llm.wait(3)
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
    { timeout: 90_000 },
  )

  for (const status of ["completed", "failed"] as const) it.live(
    `delivers every repeated ${status} Dynamic Workflow resume to its V2 host`,
    () => Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.tool("workflow", {
        script: status === "failed" ? 'throw new Error("REPEATED_WORKFLOW_FAILURE")' : 'return "REPEATED_WORKFLOW_RESULT"',
        title: "notification-resume",
      })
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const session = yield* createSession({
        title: "Notification host", agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        permission: [{ permission: "workflow.start", pattern: "*", action: "allow" }],
      }).pipe(provideInstanceEffect(directory))
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      yield* request(`/api/session/${session.id}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: { text: "Launch" } }) })
      const state = requestJson<{ runs: { runId: string; status: string }[] }>("/experimental/dynamic-workflow/state", { headers })
      const original = yield* pollWithTimeout(state.pipe(Effect.map(({ runs }) => runs.find(run => run.status === status))), "Workflow did not settle", "20 seconds")
      const database = yield* Database.Service
      for (const count of [1, 2, 3]) {
        if (count > 1) expect(yield* requestJson("/experimental/dynamic-workflow/relaunch", {
          method: "POST", headers, body: JSON.stringify({ runId: original.runId, sessionID: session.id, mode: "resume" }),
        })).toMatchObject({ ok: true, runId: original.runId })
        const inputs = yield* pollWithTimeout(
          database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(
            Effect.orDie,
            Effect.map(rows => rows.filter(row => row.prompt.text.includes(`<task-id>${original.runId}</task-id>`) && row.prompt.text.includes("<task-type>local_workflow</task-type>"))),
            Effect.map(rows => rows.length >= count && rows.every(row => row.promoted_seq !== null) ? rows : undefined),
          ), "Repeated terminal notification was not promoted", "15 seconds",
        )
        expect(inputs).toHaveLength(count)
        expect(new Set(inputs.map(row => row.id)).size).toBe(count)
        expect(inputs.every(row => row.delivery === "queue")).toBe(true)
        const messages = yield* requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message`, { headers })
        expect(messages.data.filter(message => inputs.some(input => input.id === message.id))).toHaveLength(count)
        for (const input of inputs) expect(messages.data.find(message => message.id === input.id)).toMatchObject({
          type: "user", metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
        })
        yield* pollWithTimeout(requestJson<Record<string, { type: string }>>("/session/status", { headers }).pipe(
          Effect.map(statuses => statuses[session.id]?.type !== "busy" ? true : undefined),
        ), "Host did not return to idle", "15 seconds")
      }
      expect((yield* state).runs).toHaveLength(1)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
    const session = yield* createSession({ title: "Workflow save host" }).pipe(provideInstanceEffect(directory))
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
    yield* requestJson("/command", { headers })
    const { writeDynamicWorkflowRun } = yield* Effect.promise(() => import("../../src/dynamic-workflow/persistence"))
    yield* Effect.promise(async () => {
      await Bun.write(path.join(directory, ".stodex/workflow-runs/wfr_http_save/script.js"), 'return "saved via HTTP"')
      await writeDynamicWorkflowRun(directory, {
        runId: "wfr_http_save", hostSessionID: session.id, workflowName: "http-save", status: "completed",
        phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
        startedAt: Date.now(), updatedAt: Date.now(),
      })
    })
    const { createCoordinatorExecution, publishTaskGraph } = yield* Effect.promise(() => import("../../src/tool/coordinator-state"))
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: session.id, mode: "ensure" })
    publishTaskGraph(execution, { version: 1, tasks: [{ id: "inspect", type: "lesson", title: "Inspect", prompt: "Inspect the source", outputs: [] }] }, 0)
    for (const kind of ["dynamic", "static"] as const) {
      for (const name of ["review", "custom-check"]) {
        const rejected = yield* requestJson<{ ok: boolean; reason?: string }>(`/experimental/${kind === "dynamic" ? "dynamic-workflow" : "coordinator"}/save`, {
          method: "POST", headers, body: JSON.stringify({ sessionID: session.id, runId: kind === "dynamic" ? "wfr_http_save" : execution.id, name, scope: "project" }),
        })
        expect(rejected.ok).toBe(false)
        expect(rejected.reason).toContain(`Command /${name} already exists`)
        expect(yield* Effect.promise(() => Bun.file(path.join(directory, `.stodex/${kind === "dynamic" ? `workflows/${name}.js` : `static-workflows/${name}.json`}`)).exists())).toBe(false)
      }
      const result = yield* requestJson<{ ok: boolean; path: string }>(`/experimental/${kind === "dynamic" ? "dynamic-workflow" : "coordinator"}/save`, {
        method: "POST", headers, body: JSON.stringify({ sessionID: session.id, runId: kind === "dynamic" ? "wfr_http_save" : execution.id, name: `http-${kind}`, scope: "project" }),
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
    const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        yield* llm.wait(4)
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
        const state = yield* requestJson<{ executions: { execution: { id: string } }[] }>(
          `/experimental/coordinator/state?sessionID=${session.id}&history=include`,
          { headers },
        )
        const executionID = state.executions[0]!.execution.id
        const other = yield* createSession({ title: "Other static host" }).pipe(provideInstanceEffect(directory))
        const save = (sessionID: string) => requestJson<{ ok: boolean; reason?: string }>(
          "/experimental/coordinator/save",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ runId: executionID, sessionID, name: "saved-static", scope: "project" }),
          },
        )
        expect(yield* save(other.id)).toMatchObject({ ok: false, reason: "Workflow was not found in this session" })
        const owned = yield* save(session.id)
        expect(owned.ok).toBe(false)
        expect(owned.reason).toContain("no published task graph")
      }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
    { timeout: 90_000 },
  )

  it.instance(
    "durably records one v2 prompt for exact message-ID retries",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-stodex-directory": test.directory }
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
          const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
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
        yield* llm.wait(1)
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
    { timeout: 60_000 },
  )

  it.instance(
    "prompt-bounded message pages stop before older payloads and preserve forward and reverse cursors",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const database = yield* Database.Service
        const session = yield* createSession({ title: "Bounded child transcript" })
        const headers = { "x-stodex-directory": test.directory }
        // Any accidental decode of the previous turn would fail this request.
        yield* insertCorruptV2Message(session.id)
        const prompt = SessionMessage.ID.create()
        const synthetic = SessionMessage.ID.create()
        const question = { text: "First", time: { created: 2 } }
        const interaction = {
          sessionID: session.id,
          text: "Second",
          metadata: { displayRole: "user" },
          time: { created: 4 },
        }
        yield* database.db
          .insert(SessionMessageTable)
          .values([
            { id: prompt, session_id: session.id, type: "user", seq: 2, time_created: 2, data: question },
            { id: synthetic, session_id: session.id, type: "synthetic", seq: 4, time_created: 4, data: interaction },
          ])
          .pipe(Effect.orDie)
        const first = yield* insertLegacyAssistantMessage(session.id, 3)
        const second = yield* insertLegacyAssistantMessage(session.id, 5)
        const last = yield* insertLegacyAssistantMessage(session.id, 6)
        const page = (query: string) =>
          requestJson<{
            data: { id: string }[]
            cursor: { next: string; previous: string }
          }>(`/api/session/${session.id}/message?${query}`, { headers })
        const head = yield* page("order=desc&limit=2&promptLimit=32")
        expect(head.data.map((row) => row.id)).toEqual([last.id, second.id, synthetic])
        const older = yield* page(`promptLimit=32&cursor=${head.cursor.next}`)
        expect(older.data.map((row) => row.id)).toEqual([first.id, prompt])
        const newer = yield* page(`promptLimit=32&cursor=${older.cursor.previous}`)
        expect(newer.data.map((row) => row.id)).toEqual([synthetic])
        expect((yield* page("order=desc&promptLimit=1")).data.map((row) => row.id)).toEqual([last.id])
        expect((yield* page("order=desc&limit=2")).data.map((row) => row.id)).toEqual([last.id, second.id])
        expect((yield* request(`/api/session/${session.id}/message?promptLimit=201`, { headers })).status).toBe(400)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns text-only assistant previews with the same cursors as full history",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const database = yield* Database.Service
        const session = yield* createSession({ title: "Navigation excerpts" })
        const first = yield* insertLegacyAssistantMessage(session.id, 1)
        const second = yield* insertLegacyAssistantMessage(session.id, 2)
        const blocks = [
          { type: "text", id: "first", text: "Opening" },
          { type: "tool", id: "write", name: "write", time: { created: 1 },
            state: { status: "pending", input: "Large edit".repeat(40_000) } },
          { type: "text", id: "last", text: "Ending" },
        ]
        const content = sql`json_set(${SessionMessageTable.data}, '$.content', json(${JSON.stringify(blocks)}))`
        yield* database.db.update(SessionMessageTable).set({ data: content })
          .where(eq(SessionMessageTable.id, first.id)).pipe(Effect.orDie)
        yield* database.db.update(SessionMessageTable).set({ data: sql`json_set(${content}, '$.time.completed', 3)` })
          .where(eq(SessionMessageTable.id, second.id)).pipe(Effect.orDie)
        const page = (query: string) => requestJson<{
          data: { id: string; content: typeof blocks }[]
          cursor: { next: string; previous: string }
        }>(`/api/session/${session.id}/message?${query}`, { headers: { "x-stodex-directory": instance.directory } })
        const full = yield* page("limit=1")
        const preview = yield* page("limit=1&assistantContent=text")
        expect(full.data[0].content).toEqual(blocks)
        expect(preview.cursor).toEqual(full.cursor)
        expect(preview.data[0]).toMatchObject({ id: second.id, content: [blocks[0], blocks[2]] })
        const older = yield* page(`limit=1&assistantContent=text&cursor=${full.cursor.next}`)
        expect(older.data[0]).toMatchObject({ id: first.id, content: [blocks[0], blocks[2]] })
        expect((yield* page(`limit=1&cursor=${older.cursor.previous}`)).data).toEqual(full.data)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns safe v2 unknown errors for corrupt projected messages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "v2 corrupt message" })
        yield* insertCorruptV2Message(session.id)

        const messages = yield* request(`/api/session/${session.id}/message`, {
          headers: { "x-stodex-directory": test.directory },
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
          headers: { "x-stodex-directory": test.directory },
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
          headers: { "x-stodex-directory": test.directory },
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }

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
            headers: { "x-stodex-directory": test.directory },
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
        Flag.STODEX_EXPERIMENTAL_WORKSPACES = true
        const project = yield* Project.use.fromDirectory(test.directory)
        const workspace = yield* createLocalWorkspace({
          projectID: project.project.id,
          type: "session-create-workspace",
          directory: path.join(test.directory, ".workspace-local"),
        })

        const created = yield* requestJson<Session.Info>(`${SessionPaths.create}?workspace=${workspace.id}`, {
          method: "POST",
          headers: { "x-stodex-directory": test.directory, "content-type": "application/json" },
          body: JSON.stringify({ title: "workspace session" }),
        })
        const messages = yield* request(
          `${pathFor(SessionPaths.messages, { sessionID: created.id })}?workspace=${workspace.id}`,
          {
            headers: { "x-stodex-directory": test.directory },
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
        const currentDir = path.join(test.directory, "packages", "stodex", "src")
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
          path: "packages/stodex/src",
          directory: currentDir,
        })
        const headers = { "x-stodex-directory": test.directory }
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
          headers: { "x-stodex-directory": test.directory },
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
        const headers = { "x-stodex-directory": hint, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": globalWorktreeSentinel, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": test.directory }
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
        const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
          const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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
  const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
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

it.instance(
  "records explicit Web goal results while preserving CLI defaults and replacement confirmation",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const session = yield* createSession({
        title: "Web goal",
        agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("model") },
      })
      const other = yield* createSession({ title: "Other goal" })
      const headers = { "x-stodex-directory": instance.directory, "content-type": "application/json" }
      const command = (arguments_: string, recordCommand?: boolean, replace?: number) =>
        requestJson<Goal.Result>(`/session/${session.id}/goal`, {
          method: "POST",
          headers,
          body: JSON.stringify({ arguments: arguments_, recordCommand, replace }),
        })
      const history = () =>
        requestJson<{ data: SessionMessage.Message[] }>(`/api/session/${session.id}/message?order=asc`, { headers })
      const created = yield* command("First objective")
      expect(created).toMatchObject({ shouldQuery: true, needsConfirmation: false })
      expect((yield* history()).data).toHaveLength(0)
      const status = yield* command("status", true)
      expect(status.message).toContain("First objective")
      expect((yield* history()).data).toHaveLength(2)
      const pending = yield* command("Second objective", true)
      expect(pending.needsConfirmation).toBe(true)
      expect((yield* history()).data).toHaveLength(2)
      const replaced = yield* command("Second objective", true, created.goal!.createdAt)
      expect(replaced).toMatchObject({
        shouldQuery: true,
        needsConfirmation: false,
        goal: { objective: "Second objective" },
      })
      const stale = yield* command("Stale replacement", true, created.goal!.createdAt)
      expect(stale.needsConfirmation).toBe(true)
      expect((yield* history()).data).toHaveLength(4)
      expect((yield* command("pause", true)).shouldQuery).toBe(false)
      expect((yield* command("resume", true)).shouldQuery).toBe(true)
      expect((yield* command("clear", true)).goal).toBeNull()
      const restored = (yield* history()).data
      expect(restored).toHaveLength(10)
      expect(
        restored.every((message) => message.type === "synthetic" && message.metadata?.modelVisible === false),
      ).toBe(true)
      expect(JSON.stringify(restored)).toContain("/goal Second objective")
      expect(yield* requestJson(`/session/${other.id}/goal`, { headers })).toBeNull()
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

it.live(
  "runs Web btw through the actual side-question provider without admitting a main prompt",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.text("SIDE_QUESTION_RESULT")
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url)
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      const session = yield* createSession({
        title: "Web side question",
        agent: "general",
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      }).pipe(provideInstanceEffect(directory))
      const opened = yield* request(`/api/session/${session.id}/runtime/open`, { method: "POST", headers })
      expect(opened.status).toBe(200)
      const result = yield* request(`/session/${session.id}/command`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "btw", arguments: "Preserve THIS question case", runtime: "v2" }),
      }).pipe(Effect.timeout("20 seconds"))
      expect(result.status).toBe(200)
      expect(JSON.stringify(yield* responseJson(result))).toContain("SIDE_QUESTION_RESULT")
      expect(JSON.stringify(yield* llm.inputs)).toContain("Preserve THIS question case")
      expect(yield* llm.inputs).toHaveLength(1)
      const restored = yield* requestJson<{ data: SessionMessage.Message[] }>(
        `/api/session/${session.id}/message?order=asc`,
        { headers },
      )
      expect(restored.data).toHaveLength(2)
      expect(
        restored.data.every((message) => message.type === "synthetic" && message.metadata?.modelVisible === false),
      ).toBe(true)
      const database = yield* Database.Service
      expect(
        yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, session.id))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(0)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
  { timeout: 60_000 },
)


for (const mode of ["native", "mixed", "legacy"] as const) {
  it.instance(`foreground fork HTTP preserves ${mode} history and isolates child continuation`, () => Effect.gen(function* () {
    const test = yield* TestInstance
    const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
    const source = yield* createSession({ title: "Foreground branch source" })
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    if (mode !== "native") yield* createTextMessage(source.id, "legacy-source-marker")
    if (mode !== "legacy") {
      const timestamp = yield* DateTime.now
      yield* events.publish(SessionEvent.Prompted, {
        sessionID: source.id, messageID: SessionMessage.ID.create(), timestamp,
        prompt: Prompt.make({ text: "native-source-marker" }), delivery: "steer",
      })
      yield* events.publish(SessionEvent.MessageCopied, {
        sessionID: source.id, timestamp,
        message: SessionMessage.Assistant.make({
          id: SessionMessage.ID.create(), type: "assistant", agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
          content: [{ id: "answer", type: "text", text: "native-source-answer" }],
          time: { created: timestamp, completed: timestamp }, finish: "stop",
        }),
      })
    }
    const before = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, source.id)).all()
    const sourceInfo = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, source.id)).get()
    const child = yield* requestJson<Session.Info>(`/session/${source.id}/fork`, { method: "POST", headers })
    expect(child.id).not.toBe(source.id)
    expect(child.parentID).toBeUndefined()
    expect(child.metadata?.agentView).toBeUndefined()
    const rows = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, child.id)).all()
    if (mode !== "legacy") {
      expect(rows.filter((row) => row.type === "user").map((row) => "text" in row.data ? row.data.text : "")).toContain("native-source-marker")
      expect(rows.filter((row) => row.type === "assistant").flatMap((row) => "content" in row.data ? row.data.content : [])).toContainEqual({ id: "answer", type: "text", text: "native-source-answer" })
      expect(rows.some((row) => before.some((message) => message.id === row.id))).toBe(false)
      expect(child.metadata?.copiedSession).toEqual({ source: source.id, complete: true })
      if (mode === "mixed") expect(rows.filter((row) => row.type === "user").map((row) => "text" in row.data ? row.data.text : "")).toContain("legacy-source-marker")
    }
    if (mode === "legacy") {
      const copied = yield* requestJson<SessionV1.WithParts[]>(`/session/${child.id}/message`, { headers })
      expect(copied.flatMap((message) => message.parts).filter((part) => part.type === "text").map((part) => part.text)).toEqual(["legacy-source-marker"])
      expect(rows).toEqual([])
    }
    const admitted = yield* requestJson<{ data: { id: string; admittedSeq: number } }>(`/api/session/${child.id}/prompt`, {
      method: "POST", headers,
      body: JSON.stringify({ id: SessionMessage.ID.create(), prompt: { text: "child-only-continuation" }, resume: false }),
    })
    yield* SessionInput.promoteSteers(database.db, events, child.id, admitted.data.admittedSeq)
    const continued = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, child.id)).all()
    expect(continued.some((row) => "text" in row.data && row.data.text === "child-only-continuation")).toBe(true)
    expect(yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, source.id)).all()).toEqual(before)
    expect(yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, source.id)).get()).toEqual(sourceInfo)
  }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionProjector.node])))), { git: true, config: { formatter: false, lsp: false } }, 60000)
}

it.instance("shares native first-user undo and legacy redo while admission and exact retries preserve one history", () => Effect.gen(function* () {
  const test = yield* TestInstance
  const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
  const session = yield* createSession({ title: "shared native rollback" })
  const events = yield* EventV2.Service
  const database = yield* Database.Service
  const first = SessionMessage.ID.make("msg_z_native_first")
  const second = SessionMessage.ID.make("msg_a_native_second")
  for (const messageID of [first, second]) yield* events.publish(SessionEvent.Prompted, {
    sessionID: session.id, messageID, timestamp: yield* DateTime.now,
    prompt: Prompt.make({ text: messageID }), delivery: "steer",
  })
  yield* database.db.update(SessionTable).set({ revert: { messageID: first } }).where(eq(SessionTable.id, session.id)).run()
  const upgraded = yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })
  expect(upgraded.revert?.boundary).toBe("after")
  expect(upgraded.revert?.messageIDs).toEqual([second])
  expect((yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get())?.revert).toEqual({ messageID: first })
  const staged = yield* requestJson<{ data: { messageIDs: string[]; restoreFiles: boolean; revision: string } }>(`/api/session/${session.id}/revert/stage`, {
    method: "POST", headers, body: JSON.stringify({ messageID: first, boundary: "before", files: false }),
  })
  expect(staged.data.messageIDs).toEqual([first, second])
  expect(staged.data.restoreFiles).toBe(false)
  const visible = yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })
  expect(visible.revert?.messageIDs).toEqual([first, second])
  expect(visible.revert?.revision).toBe(staged.data.revision)
  const redo = yield* requestJson<Session.Info>(`/session/${session.id}/unrevert`, { method: "POST", headers })
  expect(redo.revert).toBeUndefined()
  const undone = yield* requestJson<Session.Info>(`/session/${session.id}/revert`, {
    method: "POST", headers, body: JSON.stringify({ messageID: first }),
  })
  expect(undone.revert?.messageIDs).toEqual([first, second])
  const next = yield* requestJson<{ data: { id: string; admittedSeq: number; promotedSeq?: number } }>(`/api/session/${session.id}/prompt`, {
    method: "POST", headers, body: JSON.stringify({ id: "msg_native_continued", prompt: { text: "continue" }, resume: false }),
  })
  expect(next.data.promotedSeq).toBeUndefined()
  expect(yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()).toHaveLength(2)
  yield* SessionInput.promoteSteers(database.db, events, session.id, next.data.admittedSeq)
  expect((yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()).map((message) => String(message.id))).toEqual([next.data.id])
  const retry = yield* requestJson<{ data: { id: string; promotedSeq?: number } }>(`/api/session/${session.id}/prompt`, {
    method: "POST", headers, body: JSON.stringify({ id: first, prompt: { text: first }, resume: false }),
  })
  expect(retry.data.promotedSeq).toBeDefined()
  const after = yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })
  expect(after.revert).toBeUndefined()
  expect(yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()).toHaveLength(1)
}).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionProjector.node])))), { git: true, config: { formatter: false, lsp: false } }, 60000)


for (const partial of [false, true]) {
  it.live(`manual native compaction commits staged ${partial ? "legacy partial and native tail" : "native tail"} before summary and redo`, () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      yield* llm.text("summary of retained context", { usage: { input: 4, output: 3 } })
      const directory = yield* tmpdirScoped({ git: true })
      yield* writeV2TestProviderConfig(directory, llm.url, { autoMemoryEnabled: false })
      const headers = { "x-stodex-directory": directory, "content-type": "application/json" }
      const session = yield* createSession({ title: "rollback compaction", agent: "build", model: {
        providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model"),
      } }).pipe(provideInstanceEffect(directory))
      const events = yield* EventV2.Service
      const database = yield* Database.Service
      const legacy = MessageID.ascending()
      const retainedPart = PartID.ascending()
      const removedPart = PartID.ascending()
      if (partial) {
        yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: session.id, info: {
          id: legacy, sessionID: session.id, role: "user", agent: "build", time: { created: 1 },
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
        } })
        for (const [id, text] of [[retainedPart, "KEEP_PARTIAL_CONTEXT"], [removedPart, "REMOVE_PARTIAL_CONTEXT"]] as const)
          yield* events.publish(SessionV1.Event.PartUpdated, { sessionID: session.id, time: 1, part: {
            id, messageID: legacy, sessionID: session.id, type: "text", text,
          } })
      }
      const first = SessionMessage.ID.create()
      const second = SessionMessage.ID.create()
      for (const [messageID, text] of [[first, "KEEP_NATIVE_CONTEXT"], [second, "REMOVE_NATIVE_CONTEXT"]] as const)
        yield* events.publish(SessionEvent.Prompted, { sessionID: session.id, messageID,
          timestamp: yield* DateTime.now, prompt: Prompt.make({ text }), delivery: "steer",
        })
      yield* requestJson(`/api/session/${session.id}/revert/stage`, { method: "POST", headers,
        body: JSON.stringify({ messageID: partial ? legacy : second, partID: partial ? removedPart : undefined, boundary: "before", files: false }),
      })
      const compact = yield* request(`/api/session/${session.id}/compact`, { method: "POST", headers })
      expect(compact.status).toBe(204)
      expect((yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })).revert).toBeUndefined()
      const inputs = JSON.stringify(yield* llm.inputs)
      expect(inputs).toContain(partial ? "KEEP_PARTIAL_CONTEXT" : "KEEP_NATIVE_CONTEXT")
      expect(inputs).not.toContain("REMOVE_NATIVE_CONTEXT")
      expect(inputs).not.toContain("REMOVE_PARTIAL_CONTEXT")
      const rows = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()
      expect(rows.some((row) => row.id === second)).toBe(false)
      expect(rows.some((row) => row.id === first)).toBe(!partial)
      expect(rows.some((row) => row.type === "compaction")).toBe(true)
      if (partial) {
        const parts = yield* database.db.select().from(PartTable).where(eq(PartTable.session_id, session.id)).all()
        expect(parts.map((part) => part.id)).toEqual([retainedPart])
      }
      expect((yield* request(`/api/session/${session.id}/revert/clear`, { method: "POST", headers })).status).toBe(204)
      const after = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()
      expect(after.map((row) => row.id)).toEqual(rows.map((row) => row.id))
      expect((yield* requestJson<Session.Info>(`/session/${session.id}`, { headers })).revert).toBeUndefined()
      expect(yield* llm.calls).toBe(1)
    }).pipe(
      Effect.provide(TestLLMServer.layer),
      Effect.provide(AppNodeBuilder.build(LayerNode.group([CrossSpawnSpawner.node, EventV2.node, SessionProjector.node]))),
    ), { timeout: 60000 })
}


it.instance("clear removes staged summaries durably and publishes existing message tombstones without deleting notifications", () => Effect.gen(function* () {
  const test = yield* TestInstance
  const headers = { "x-stodex-directory": test.directory, "content-type": "application/json" }
  const session = yield* createSession({ title: "summary invalidation" })
  const events = yield* EventV2.Service
  const database = yield* Database.Service
  const first = SessionMessage.ID.create()
  const hidden = SessionMessage.ID.create()
  for (const messageID of [first, hidden]) yield* events.publish(SessionEvent.Prompted, {
    sessionID: session.id, messageID, timestamp: yield* DateTime.now, prompt: Prompt.make({ text: messageID }), delivery: "steer",
  })
  const staged = yield* requestJson<{ data: { revision: string } }>(`/api/session/${session.id}/revert/stage`, {
    method: "POST", headers, body: JSON.stringify({ messageID: hidden, boundary: "before", files: false }),
  })
  const summaries = [SessionMessage.ID.create(), SessionMessage.ID.create()]
  for (const messageID of summaries) yield* events.publish(SessionEvent.Compaction.Ended, {
    sessionID: session.id, messageID, timestamp: yield* DateTime.now, reason: "auto", text: "summary of staged view", recent: "", revertContext: { sessionID: session.id, scope: staged.data.revision },
  })
  const notification = SessionMessage.ID.create()
  yield* events.publish(SessionEvent.Synthetic, { sessionID: session.id, messageID: notification, timestamp: yield* DateTime.now, text: "preserve background completion" })
  expect((yield* request(`/api/session/${session.id}/revert/clear`, { method: "POST", headers })).status).toBe(204)
  const rows = yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, session.id)).all()
  expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([first, hidden, notification]))
  expect(rows.some((row) => summaries.includes(row.id))).toBe(false)
  const removed = yield* database.db.select().from(EventTable).where(eq(EventTable.aggregate_id, session.id)).all()
  expect(removed.filter((event) => event.type === "session.next.message.removed.1").map((event) => event.data.messageID)).toEqual(summaries)
}).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionProjector.node])))), { git: true, config: { formatter: false, lsp: false } }, 60000)
