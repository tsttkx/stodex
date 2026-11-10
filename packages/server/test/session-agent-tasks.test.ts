import { expect, test } from "bun:test"
import path from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { Global } from "@stodex-ai/core/global"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { members } from "@stodex-ai/core/session/agent-task"
import {
  SessionTable,
  SessionAgentTaskTable,
  SessionMessageTable,
  SessionInputTable,
} from "@stodex-ai/core/session/sql"
import { EventTable } from "@stodex-ai/core/event/sql"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { Project } from "../../schema/src/project"
import { Session } from "../../schema/src/session"
import { SessionMessage } from "../../schema/src/session-message"
import { SessionAgentTask } from "../../schema/src/session-agent-task"
import { AbsolutePath } from "../../schema/src/schema"
import { makeSessionGroup } from "@stodex-ai/protocol/groups/session"
import { SessionHandler } from "../src/handlers/session"
import { SessionLocationMiddleware, sessionLocationLayer } from "../src/middleware/session-location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createStodexClient } from "../../sdk/js/src/v2/client"

test("ordinary Task members HTTP preserves recursive ledger outcomes, excludes unrelated trees, and stays read-only", async () => {
  await using directory = await tmpdir()
  await Bun.write(path.join(directory.path, "other", ".keep"), "")
  const root = Session.ID.create()
  const other = Session.ID.create()
  const child = Session.ID.create()
  const nested = Session.ID.create()
  const leaf = Session.ID.create()
  const closing = Session.ID.create()
  const failed = Session.ID.create()
  const preparing = Session.ID.create()
  const fork = Session.ID.create()
  const staticChild = Session.ID.create()
  const dynamicChild = Session.ID.create()
  const otherChild = Session.ID.create()
  const underFork = Session.ID.create()
  const underStatic = Session.ID.create()
  const underDynamic = Session.ID.create()
  const resultMessageID = SessionMessage.ID.create()
  const entries: Array<{ id: Session.ID; parentID?: Session.ID; metadata?: Record<string, unknown> }> = [
    { id: root },
    { id: other },
    { id: child, parentID: root },
    { id: nested, parentID: child },
    { id: leaf, parentID: nested },
    { id: closing, parentID: root },
    { id: failed, parentID: root },
    { id: fork, parentID: root },
    { id: staticChild, parentID: root, metadata: { staticWorkflow: { runID: "static-run" } } },
    { id: dynamicChild, parentID: root, metadata: { dynamicWorkflow: { runID: "dynamic-run" } } },
    { id: otherChild, parentID: other },
    { id: underFork, parentID: fork },
    { id: underStatic, parentID: staticChild },
    { id: underDynamic, parentID: dynamicChild },
  ]
  const task = (
    taskID: string,
    childID: Session.ID,
    parentID: Session.ID,
    state: SessionAgentTask.Task["state"],
  ): SessionAgentTask.Task => ({
    taskID,
    childID,
    source: { parentSessionID: parentID, assistantMessageID: SessionMessage.ID.create(), toolCallID: "internal-call" },
    inputID: SessionMessage.ID.create(),
    authorization: "private-authorization-snapshot",
    name: taskID,
    description: `Inspect ${taskID}`,
    agent: "general",
    parentAgent: "parent-only",
    query: { background: true, contextMode: "fresh", maxTurns: 12, interactive: true },
    state,
    timeCreated: 10,
    timeUpdated: 20,
    notification: {
      id: SessionMessage.ID.create(),
      parentSessionID: parentID,
      prompt: { text: "private-notification-prompt" },
    },
  })
  const tasks: SessionAgentTask.Task[] = [
    ...Array.from({ length: 24 }, (_, index) => ({
      ...task(`historical-child-${index}`, child, root, "settled"),
      outcome: {
        status: "completed" as const,
        reason: "historical",
        text: `private-history-${index}:` + "x".repeat(131072),
      },
    })),
    { ...task("old-child", child, root, "settled"), outcome: { status: "completed", reason: "old" } },
    task("running-child", child, root, "running"),
    { ...task("deep-leaf", leaf, nested, "running"), query: {} },
    {
      ...task("nested-complete", nested, child, "settled"),
      outcome: {
        status: "completed",
        reason: "done",
        text: "private-current-result:" + "x".repeat(1048576),
        resultMessageID,
        inputIDs: [SessionMessage.ID.create()],
        worktree: { directory: "private-worktree", retained: false },
        usage: {
          inputTokens: 1,
          outputTokens: 2,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          toolUses: 3,
          durationMs: 42,
        },
      },
    },
    {
      ...task("closing-cancelled", closing, root, "closing"),
      query: { background: false, contextMode: "fork" },
      outcome: { status: "cancelled", reason: "stopped", cancellationSource: "user" },
    },
    { ...task("failed-child", failed, root, "settled"), outcome: { status: "failed", reason: "provider failure" } },
    task("reserved-before-child", preparing, root, "preparing"),
    task("other-root", otherChild, other, "running"),
    {
      ...task("old-static-child", staticChild, root, "settled"),
      outcome: { status: "completed", reason: "private-workflow-history" },
    },
    {
      ...task("old-dynamic-child", dynamicChild, root, "settled"),
      outcome: { status: "completed", reason: "private-workflow-history" },
    },
    task("static-child", staticChild, root, "running"),
    task("dynamic-child", dynamicChild, root, "running"),
    task("fork-descendant", underFork, fork, "running"),
    task("static-descendant", underStatic, staticChild, "running"),
    task("dynamic-descendant", underDynamic, dynamicChild, "running"),
  ]
  const expected = Promise.withResolvers<SessionAgentTask.Task[]>()
  const inspection = Promise.withResolvers<() => Promise<string>>()
  const services = AppNodeBuilder.build(
    LayerNode.group([SessionV2.node, Database.node, LocationServiceMap.node, FSUtil.node]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [
        Global.node,
        Global.layerWith({ data: directory.path, state: directory.path, config: path.join(directory.path, "config") }),
      ],
      [SessionExecution.node, SessionExecution.noopLayer],
    ],
  ).pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const database = Context.get(context, Database.Service)
        yield* database.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory.path), sandboxes: [] })
          .run()
        yield* database.db
          .insert(SessionTable)
          .values(
            entries.map((entry) => ({
              id: entry.id,
              parent_id: entry.parentID,
              project_id: Project.ID.global,
              directory:
                entry.id === other || entry.parentID === other ? path.join(directory.path, "other") : directory.path,
              slug: entry.id,
              title: entry.id,
              version: "test",
              metadata: entry.metadata,
            })),
          )
          .run()
        yield* database.db
          .insert(SessionAgentTaskTable)
          .values(
            tasks.map((entry) => ({
              task_id: entry.taskID,
              child_id: entry.childID,
              parent_session_id: entry.source.parentSessionID,
              state: entry.state,
              data: entry,
            })),
          )
          .run()
        expected.resolve(yield* members(database.db, root))
        inspection.resolve(() =>
          Effect.runPromise(
            Effect.gen(function* () {
              return JSON.stringify({
                sessions: yield* database.db.select().from(SessionTable).all(),
                tasks: yield* database.db.select().from(SessionAgentTaskTable).all(),
                inputs: yield* database.db.select().from(SessionInputTable).all(),
                messages: yield* database.db.select().from(SessionMessageTable).all(),
                events: yield* database.db.select().from(EventTable).all(),
              })
            }).pipe(Effect.provideContext(context)),
          ),
        )
      }),
    ),
  )
  const routes = HttpApiBuilder.layer(HttpApi.make("server").add(makeSessionGroup(SessionLocationMiddleware))).pipe(
    Layer.provide(SessionHandler),
    Layer.provide(sessionLocationLayer),
    Layer.provide(authorizationLayer),
    Layer.provide(schemaErrorLayer),
    Layer.provide(
      ServerAuth.Config.configLayer({ username: "stodex", password: Option.some("isolated-test-password") }),
    ),
    HttpRouter.provideRequest(Layer.effect(FSUtil.Service, FSUtil.Service)),
    Layer.provide(services),
    Layer.provide(HttpServer.layerServices),
  )
  const web = HttpRouter.toWebHandler(routes, { disableLogger: true })
  const headers = { authorization: `Basic ${Buffer.from("stodex:isolated-test-password").toString("base64")}` }
  const get = (id: Session.ID) =>
    web.handler(new Request(`http://localhost/api/session/${id}/agent-tasks`, { headers }))
  try {
    // Build the shared database without admitting or executing any model input.
    const denied = await web.handler(new Request(`http://localhost/api/session/${root}/agent-tasks`))
    expect(denied.status).toBe(401)
    const inspect = await inspection.promise
    const before = await inspect()
    const status = new Request(`http://localhost/api/session/${root}/compaction-status`, { headers })
    expect(await (await web.handler(status)).json()).toEqual({ data: null })
    expect((await web.handler(new Request(status.url))).status).toBe(401)
    const response = await get(root)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: SessionAgentTask.Member[] }
    expect(JSON.stringify(body).length).toBeLessThan(8192)
    expect(body.data.map((entry) => [entry.taskID, entry.childID, entry.parentID, entry.state])).toEqual(
      (await expected.promise).map((entry) => [entry.taskID, entry.childID, entry.source.parentSessionID, entry.state]),
    )
    expect(body.data.map((entry) => entry.taskID).sort()).toEqual([
      "closing-cancelled",
      "deep-leaf",
      "failed-child",
      "nested-complete",
      "reserved-before-child",
      "running-child",
    ])
    expect(Schema.decodeUnknownSync(Schema.Array(SessionAgentTask.Member))(body.data)).toEqual(body.data)
    expect(body.data.find((entry) => entry.childID === child)).toMatchObject({
      state: "running",
      active: false,
      parentID: root,
      background: true,
      contextMode: "fresh",
    })
    expect(body.data.find((entry) => entry.childID === nested)).toMatchObject({
      state: "settled",
      parentID: child,
      timeCreated: 10,
      timeUpdated: 20,
      outcome: { status: "completed", reason: "done", resultMessageID, durationMs: 42 },
    })
    expect(body.data.find((entry) => entry.childID === closing)).toMatchObject({
      state: "closing",
      background: false,
      contextMode: "fork",
      outcome: { status: "cancelled", cancellationSource: "user" },
    })
    expect(body.data.find((entry) => entry.childID === leaf)).not.toHaveProperty("background")
    expect(body.data.find((entry) => entry.childID === leaf)).not.toHaveProperty("contextMode")
    expect(body.data.find((entry) => entry.childID === failed)).toMatchObject({
      state: "settled",
      outcome: { status: "failed" },
    })
    expect(body.data.find((entry) => entry.childID === preparing)).not.toHaveProperty("outcome")
    for (const entry of body.data) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          "active",
          "agent",
          ...(entry.background === undefined ? [] : ["background"]),
          "childID",
          ...(entry.contextMode === undefined ? [] : ["contextMode"]),
          "description",
          "name",
          ...(entry.outcome ? ["outcome"] : []),
          "parentID",
          "state",
          "taskID",
          "timeCreated",
          "timeUpdated",
        ].sort(),
      )
      expect(entry).not.toHaveProperty("authorization")
      expect(entry).not.toHaveProperty("notification")
      if (entry.outcome) {
        expect(Object.keys(entry.outcome).sort()).toEqual(
          [
            "status",
            "reason",
            ...(entry.outcome.resultMessageID ? ["resultMessageID"] : []),
            ...(entry.outcome.cancellationSource ? ["cancellationSource"] : []),
            ...(entry.outcome.durationMs !== undefined ? ["durationMs"] : []),
          ].sort(),
        )
      }
    }
    expect(JSON.stringify(body)).not.toContain("private-")
    const subtree = (await (await get(child)).json()) as { data: SessionAgentTask.Member[] }
    expect(subtree.data.map((entry) => entry.taskID).sort()).toEqual(["deep-leaf", "nested-complete"])
    expect(await (await get(other)).json()).toMatchObject({ data: [{ taskID: "other-root", parentID: other }] })
    expect(await (await get(nested)).json()).toMatchObject({ data: [{ taskID: "deep-leaf", parentID: nested }] })
    expect(await (await get(leaf)).json()).toEqual({ data: [] })
    expect((await get(Session.ID.create())).status).toBe(404)
    const client = createStodexClient({
      baseUrl: "http://localhost",
      headers,
      fetch: Object.assign(
        (request: RequestInfo | URL, init?: RequestInit) => web.handler(new Request(request, init)),
        { preconnect: fetch.preconnect },
      ),
    })
    expect((await client.v2.session.agentTasks({ sessionID: root }, { throwOnError: true })).data).toEqual(body)
    expect(await inspect()).toBe(before)
  } finally {
    await web.dispose()
  }
}, 30_000)
