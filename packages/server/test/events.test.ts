import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { SessionStatusEvent } from "../../schema/src/session-status-event"
import { SessionID } from "../../schema/src/session-id"
import { EventGroup } from "@opencode-ai/protocol/groups/event"
import { EventHandler } from "../src/handlers/event"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test("the public event stream survives internal events and delivers the next public event", async () => {
  await using directory = await tmpdir()
  const services = AppNodeBuilder.build(EventV2.node, [
    [Database.node, Database.layerFromPath(":memory:")],
    [Global.node, Global.layerWith({ data: directory.path, state: directory.path, config: path.join(directory.path, "config") })],
  ])
  await Effect.runPromise(Effect.gen(function* () {
    const events = yield* EventV2.Service
    const web = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(HttpApi.make("server").add(EventGroup)).pipe(
        Layer.provide(EventHandler),
        Layer.provide(authorizationLayer),
        Layer.provide(schemaErrorLayer),
        Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.none() })),
        Layer.provide(Layer.succeed(EventV2.Service, events)),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true },
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()))
    const response = yield* Effect.promise(() => web.handler(new Request("http://localhost/api/event")))
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel()).pipe(Effect.ignore))
    expect(yield* readEvent(reader)).toContain("server.connected")
    yield* events.publish(EventV2.define({ type: "internal.review.event", schema: {} }), {})
    yield* events.publish(SessionStatusEvent.Status, { sessionID: SessionID.make("ses_event_review"), status: { type: "idle" } })
    expect(yield* readEvent(reader)).toContain("session.status")
  }).pipe(Effect.scoped, Effect.provide(services)))
}, 15_000)

function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return Effect.gen(function* () {
    while (true) {
      const next = yield* Effect.promise(() => reader.read())
      expect(next.done).toBe(false)
      const text = new TextDecoder().decode(next.value)
      if (text.includes("data:")) return text
    }
  }).pipe(Effect.timeout("2 seconds"))
}
