import { expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Config, Effect, Exit, Fiber, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import http from "node:http"
import { Permission } from "@/permission"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { Session } from "@/session/session"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const app = AppNodeBuilder.build(LayerNode.group([Session.node, Permission.node]), [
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

for (const reply of ["once", "always", "reject"] as const) {
  for (const route of ["owner", "foreign", "unscoped"] as const) {
    it.instance(`${route} permission HTTP route preserves ownership for ${reply}`, () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const session = yield* Session.Service
        const permission = yield* Permission.Service
        const owner = yield* session.create({ title: "permission owner" })
        const foreign = yield* session.create({ title: "different session" })
        const input = {
          id: PermissionV1.ID.ascending(),
          sessionID: owner.id,
          permission: "bash",
          patterns: ["review-command"],
          always: ["review-command"],
          metadata: {},
          ruleset: [],
        }
        const siblingID = PermissionV1.ID.ascending()
        const waiting = yield* permission.ask(input).pipe(Effect.exit, Effect.forkScoped)
        const sibling = yield* permission.ask({ ...input, id: siblingID }).pipe(Effect.exit, Effect.forkScoped)
        yield* pollWithTimeout(
          permission.list().pipe(Effect.map((pending) => (pending.length === 2 ? pending : undefined))),
          "Both requests must be pending before HTTP approval",
        )
        const listed = yield* HttpClientRequest.get("/permission").pipe(
          HttpClientRequest.setHeader("x-opencode-directory", instance.directory),
          HttpClient.execute,
        )
        expect(listed.status).toBe(200)
        expect(yield* listed.json).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: input.id, sessionID: owner.id }),
            expect.objectContaining({ id: siblingID, sessionID: owner.id }),
          ]),
        )
        const response = yield* HttpClientRequest.post(
          route === "unscoped"
            ? `/permission/${input.id}/reply`
            : `/session/${route === "foreign" ? foreign.id : owner.id}/permissions/${input.id}`,
        ).pipe(
          HttpClientRequest.setHeader("x-opencode-directory", instance.directory),
          HttpClientRequest.bodyJson(route === "unscoped" ? { reply } : { response: reply }),
          Effect.flatMap(HttpClient.execute),
        )
        if (route === "foreign") {
          expect({
            status: response.status,
            pending: (yield* permission.list()).map((item) => item.id).sort(),
            action: yield* permission.check(input),
          }).toEqual({ status: 404, pending: [input.id, siblingID].sort(), action: "ask" })
          expect(yield* response.json).toEqual({
            _tag: "PermissionNotFoundError",
            requestID: input.id,
            message: `Permission request not found: ${input.id}`,
          })
          expect((yield* permission.list()).map((item) => item.id).sort()).toEqual([input.id, siblingID].sort())
          expect(yield* permission.check(input)).toBe("ask")
          const retry = yield* HttpClientRequest.post(`/session/${owner.id}/permissions/${input.id}`).pipe(
            HttpClientRequest.setHeader("x-opencode-directory", instance.directory),
            HttpClientRequest.bodyJson({ response: reply }),
            Effect.flatMap(HttpClient.execute),
          )
          expect(retry.status).toBe(200)
          expect(yield* retry.json).toBe(true)
        }
        if (route !== "foreign") {
          expect(response.status).toBe(200)
          expect(yield* response.json).toBe(true)
        }
        expect(Exit.isSuccess(yield* awaitWithTimeout(Fiber.join(waiting), "Owner request did not settle"))).toBe(
          reply !== "reject",
        )
        if (reply === "once") {
          expect((yield* permission.list()).map((item) => item.id)).toEqual([siblingID])
          yield* permission.reply({ requestID: siblingID, reply: "once" })
        }
        expect(Exit.isSuccess(yield* awaitWithTimeout(Fiber.join(sibling), "Sibling request did not settle"))).toBe(
          reply !== "reject",
        )
        expect(yield* permission.list()).toEqual([])
        expect(yield* permission.check(input)).toBe(reply === "always" ? "allow" : "ask")
      }),
    )
  }
}
