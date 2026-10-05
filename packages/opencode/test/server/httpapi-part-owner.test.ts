import { expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Config, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import http from "node:http"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { Session } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const app = AppNodeBuilder.build(Session.node, [
  [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
])
const routes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(HttpApiApp.routes, {
  disableListenLog: true,
  disableLogger: true,
})
const server = routes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(
    Layer.suspend(() => {
      const server = http.createServer()
      return HttpServer.layerTestClient.pipe(
        Layer.provide(
          Layer.fresh(FetchHttpClient.layer).pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
          ),
        ),
        Layer.provideMerge(
          NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0, disablePreemptiveShutdown: true }).pipe(
            // Close only this test's sockets before Bun waits for server shutdown.
            Layer.tap(() => Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))),
          ),
        ),
      )
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(app, server))

for (const method of ["PATCH", "DELETE"] as const) {
  for (const route of ["owner", "foreign-session", "foreign-message"] as const) {
    it.instance(`${method} part HTTP route preserves ${route} ownership`, () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const session = yield* Session.Service
        const owner = yield* session.create({ title: "part owner" })
        const foreign = yield* session.create({ title: "different session" })
        const first = yield* session.updateMessage({
          id: MessageID.ascending(),
          sessionID: owner.id,
          role: "user",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
          time: { created: Date.now() },
        })
        const second = yield* session.updateMessage({ ...first, id: MessageID.ascending() })
        const part = yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: owner.id,
          messageID: first.id,
          type: "text",
          text: "original content",
        })
        const sessionID = route === "foreign-session" ? foreign.id : owner.id
        const messageID = route === "foreign-message" ? second.id : first.id
        const request = HttpClientRequest.make(method)(
          `/session/${sessionID}/message/${messageID}/part/${part.id}`,
        ).pipe(HttpClientRequest.setHeader("x-opencode-directory", instance.directory))
        const response = yield* method === "PATCH"
          ? request.pipe(
              HttpClientRequest.bodyJson({ ...part, sessionID, messageID, text: "modified content" }),
              Effect.flatMap(HttpClient.execute),
            )
          : HttpClient.execute(request)
        const stored = yield* session.getPart({ sessionID: owner.id, messageID: first.id, partID: part.id })
        if (route !== "owner") {
          expect({ status: response.status, stored }).toEqual({ status: 404, stored: part })
          expect(yield* response.json).toMatchObject({ name: "NotFoundError" })
          return
        }
        expect(response.status).toBe(200)
        expect(yield* response.json).toEqual(method === "DELETE" ? true : { ...part, text: "modified content" })
        expect(stored).toEqual(method === "DELETE" ? undefined : { ...part, text: "modified content" })
      }),
    )
  }
}
