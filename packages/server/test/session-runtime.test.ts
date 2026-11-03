import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { Global } from "@stodex-ai/core/global"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { TeamStore } from "@stodex-ai/core/team-store"
import { makeSessionGroup } from "@stodex-ai/protocol/groups/session"
import { SessionHandler } from "../src/handlers/session"
import { SessionLocationMiddleware, sessionLocationLayer } from "../src/middleware/session-location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createStodexClient } from "../../sdk/js/src/v2/client"

test("runtime HTTP endpoints open and close the existing Session without resuming input", async () => {
  await using directory = await tmpdir()
  const compactions: Parameters<SessionExecution.Interface["compact"]>[0][] = []
  const previous = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
  process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "1"
  try {
    const services = AppNodeBuilder.build(
      LayerNode.group([SessionV2.node, TeamStore.node, Database.node, LocationServiceMap.node, FSUtil.node]),
      [
        [Database.node, Database.layerFromPath(":memory:")],
        [
          Global.node,
          Global.layerWith({
            data: directory.path,
            state: directory.path,
            config: path.join(directory.path, "config"),
          }),
        ],
        [SessionExecution.node, Layer.effect(SessionExecution.Service, Effect.gen(function* () {
          const execution = yield* SessionExecution.Service
          return { ...execution, compact: (input: Parameters<SessionExecution.Interface["compact"]>[0]) => Effect.sync(() => { compactions.push(input) }) }
        })).pipe(Layer.provide(SessionExecution.noopLayer))],
      ],
    )
    const routes = HttpApiBuilder.layer(HttpApi.make("server").add(makeSessionGroup(SessionLocationMiddleware))).pipe(
      Layer.provide(SessionHandler),
      Layer.provide(sessionLocationLayer),
      Layer.provide(authorizationLayer),
      Layer.provide(schemaErrorLayer),
      Layer.provide(ServerAuth.Config.configLayer({ username: "stodex", password: Option.none() })),
      HttpRouter.provideRequest(Layer.effect(FSUtil.Service, FSUtil.Service)),
      Layer.provide(services),
      Layer.provide(HttpServer.layerServices),
    )
    const server = HttpRouter.toWebHandler(routes, { disableLogger: true })
    try {
      const created = await server.handler(
        new Request("http://localhost/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ location: { directory: AbsolutePath.make(directory.path) } }),
        }),
      )
      expect(created.status).toBe(200)
      const lead = ((await created.json()) as { data: { id: string } }).data
      const open = await server.handler(
        new Request(`http://localhost/api/session/${lead.id}/runtime/open`, { method: "POST" }),
      )
      expect(open.status).toBe(200)
      expect(await open.json()).toEqual({ data: true })
      const close = await server.handler(
        new Request(`http://localhost/api/session/${lead.id}/runtime/close`, { method: "POST" }),
      )
      expect(close.status).toBe(200)
      expect(await close.json()).toEqual({ data: true })
      const existing = await server.handler(new Request(`http://localhost/api/session/${lead.id}`))
      expect(existing.status).toBe(200)
      expect(await existing.json()).toMatchObject({ data: { id: lead.id, metadata: { interactive: false } } })
      const context = await server.handler(new Request(`http://localhost/api/session/${lead.id}/context`))
      expect(context.status).toBe(200)
      expect(await context.json()).toEqual({ data: [] })
      const missing = await server.handler(
        new Request("http://localhost/api/session/ses_runtime_missing/runtime/open", { method: "POST" }),
      )
      expect(missing.status).toBe(404)
      const client = createStodexClient({
        baseUrl: "http://localhost",
        fetch: Object.assign((request: RequestInfo | URL, init?: RequestInit) => server.handler(new Request(request, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const focus = "保留模型、effort & constraints\nsource references"
      await client.v2.session.compact({ sessionID: lead.id, requestID: "focus-request", customInstructions: focus }, { throwOnError: true })
      expect(compactions).toHaveLength(1)
      expect(String(compactions[0]?.sessionID)).toBe(lead.id)
      expect(compactions[0]?.requestID).toBe("focus-request")
      expect(compactions[0]?.customInstructions).toBe(focus)
      expect(compactions[0]?.model).toBeUndefined()
      expect(compactions[0]?.reason).toBeUndefined()
      await client.v2.session.compact({ sessionID: lead.id }, { throwOnError: true })
      expect(compactions[1]?.customInstructions).toBeUndefined()
      expect((await client.v2.session.backgroundTasks({ sessionID: lead.id }, { throwOnError: true })).data)
        .toEqual({ data: [] })
      const missingTasks = await server.handler(new Request("http://localhost/api/session/ses_runtime_missing/background-tasks", { method: "POST" }))
      expect(missingTasks.status).toBe(404)
      const inputs = await Promise.all([true, true, false, true].map((interactive, index) => client.v2.session.prompt({
        sessionID: lead.id, prompt: { text: `Interrupt boundary ${index}`, execution: { interactive } },
        delivery: "queue", resume: false,
      }, { throwOnError: true })))
      const ids = inputs.map(input => input.data.data.id)
      // A bare interrupt must not expand its cancellation scope to pending inputs.
      expect((await client.v2.session.interrupt({ sessionID: lead.id }, { throwOnError: true })).data).toEqual({ cancelled: [] })
      const interrupted = await client.v2.session.interrupt({ sessionID: lead.id, inputIDs: ids.slice(0, 3) }, { throwOnError: true })
      expect(interrupted.data).toEqual({ cancelled: ids.slice(0, 2) })
      // A request with one ID exercises query decoding separately from repeated IDs.
      expect((await client.v2.session.interrupt({ sessionID: lead.id, inputIDs: [ids[0]!] }, { throwOnError: true })).data)
        .toEqual({ cancelled: [ids[0]] })
      const history = await server.handler(new Request(`http://localhost/api/session/${lead.id}/history`))
      const recorded = await history.json() as { data: Array<{ type: string; data: { messageID?: string; decision?: string } }> }
      expect(recorded.data.filter(event => event.data.decision === "cancel").map(event => event.data.messageID)).toEqual(ids.slice(0, 2))
    } finally {
      await server.dispose()
    }
  } finally {
    if (previous === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
    if (previous !== undefined) process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous
  }
}, 20_000)
