import { afterEach, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { HttpServer } from "effect/unstable/http"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { createStodexClient } from "@stodex-ai/sdk/v2"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { Session } from "@/session/session"
import { MessageID } from "@/session/schema"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { httpApiLayer } from "./httpapi-layer"

const appLayer = AppNodeBuilder.build(
  LayerNode.group([CrossSpawnSpawner.node, InstanceStore.node, Database.node, Session.node, SessionProjector.node]),
  [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))]],
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.instance("generated SDK reads cumulative session usage through the real HttpApi and enforces the batch limit", () => Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer
  const instance = yield* TestInstance
  const sessions = yield* Session.Service
  const database = yield* Database.Service
  const sdk = createStodexClient({ baseUrl: HttpServer.formatAddress(server.address), directory: instance.directory })
  const projected = yield* sessions.create({})
  const legacy = yield* sessions.create({})
  yield* database.db.run(sql`update session set tokens_input = 100, tokens_output = 200, tokens_reasoning = 300,
    tokens_cache_read = 400, tokens_cache_write = 500 where id = ${projected.id}`)
  yield* database.db.run(sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values
    (${MessageID.ascending()}, ${projected.id}, 'assistant', 1, 1, 1, ${JSON.stringify({
      content: [{ type: "tool", name: "read", id: "read", state: { status: "completed", output: "PRIVATE TOOL OUTPUT" } }],
      tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 200, write: 50 } },
    })})`)
  yield* database.db.run(sql`insert into message (id, session_id, time_created, time_updated, data) values
    (${MessageID.ascending()}, ${legacy.id}, 1, 1, ${JSON.stringify({ role: "assistant", tokens: { input: 100, output: 20 } })}),
    (${MessageID.ascending()}, ${legacy.id}, 2, 2, ${JSON.stringify({ role: "assistant", tokens: { input: 200, output: 30 } })})`)

  const response = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: [projected.id, legacy.id] }))
  expect({ status: response.response.status, error: response.error }).toEqual({ status: 200, error: undefined })
  expect(response.data).toEqual({
    [projected.id]: { tokenCount: 1500, toolCount: 1 },
    [legacy.id]: { tokenCount: 350, toolCount: 0 },
  })
  expect(response.error).toBeUndefined()
  const context = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: [projected.id, legacy.id], mode: "context" }))
  expect(context.response.status).toBe(200)
  expect(context.data).toEqual({
    [projected.id]: { tokenCount: 380, toolCount: 1 },
    [legacy.id]: { tokenCount: 230, toolCount: 0 },
  })
  const unmeasured = yield* sessions.create({})
  const unknown = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: [unmeasured.id], mode: "context" }))
  expect(unknown.data).toEqual({
    [unmeasured.id]: { tokenCount: 0, toolCount: 0, usageKnown: false },
  })

  const limit = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: Array.from({ length: 100 }, () => projected.id) }))
  expect(limit.response.status).toBe(200)
  expect(limit.data).toEqual({ [projected.id]: { tokenCount: 1500, toolCount: 1 } })
  const oversized = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: Array.from({ length: 101 }, () => projected.id) }))
  expect(oversized.response.status).toBe(400)
  expect(oversized.data).toBeUndefined()

  const empty = yield* Effect.promise(() => sdk.session.usage({ sessionIDs: [] }))
  expect(empty.response.status).toBe(200)
  expect(empty.data).toEqual({})
  const missing = yield* Effect.promise(() => sdk.session.usage())
  expect(missing.response.status).toBe(400)
}), { config: { formatter: false, lsp: false } }, 30000)
