import { expect, spyOn } from "bun:test"
import { Server } from "node:http"
import { Effect, Exit, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { PluginInput } from "@opencode-ai/plugin"
import { testEffect } from "../lib/effect"
import { CodexAuthPlugin } from "../../src/plugin/openai/codex"
import { ProviderAuth } from "../../src/provider/auth"
import { Plugin } from "../../src/plugin"
import { Auth } from "../../src/auth"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
for (const action of ["success", "dispose"] as const) {
  it.instance(
    `Codex resolved browser tokens before delayed callback: ${action}`,
    () =>
      Effect.gen(function* () {
        const servers: Server[] = []
        const listen = Server.prototype.listen
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
              servers.push(this)
              return Reflect.apply(listen, this, [0, ...args.slice(1)])
            }),
          ),
          (spy) =>
            Effect.promise(async () => {
              spy.mockRestore()
              for (const server of servers) {
                server.closeAllConnections()
                await new Promise<void>((resolve) => server.close(() => resolve()))
              }
            }),
        )
        const upstream = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                await request.text()
                return Response.json({
                  access_token: "fixture-access",
                  refresh_token: "fixture-refresh",
                  expires_in: 600,
                })
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        const originalFetch = fetch
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation(
              Object.assign(
                (input: RequestInfo | URL, init?: RequestInit) => {
                  const url = new URL(input instanceof Request ? input.url : String(input))
                  if (url.href === "https://auth.openai.com/oauth/token") return originalFetch(upstream.url, init)
                  if (url.hostname === "127.0.0.1") return originalFetch(input, init)
                  throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`)
                },
                { preconnect: originalFetch.preconnect },
              ),
            ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )
        const hooks = yield* Effect.acquireRelease(
          Effect.promise(() => CodexAuthPlugin({} as PluginInput)),
          (hooks) => Effect.promise(async () => hooks.dispose?.()),
        )
        const list = Effect.succeed([hooks])
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          const input = { providerID: ProviderV2.ID.make("openai"), method: 0 }
          expect((yield* auth.methods())[input.providerID]?.[0]?.type).toBe("oauth")
          yield* stored.set(input.providerID, { type: "api", key: "fixture-existing" })
          const authorization = yield* auth.authorize(input)
          if (!authorization) throw new Error("Authorization missing")
          const address = servers[0].address()
          if (!address || typeof address === "string") throw new Error("Owned callback missing")
          const response = yield* Effect.promise(() =>
            fetch(
              `http://127.0.0.1:${address.port}/auth/callback?${new URLSearchParams({
                state: new URL(authorization.url).searchParams.get("state")!,
                code: "fixture-code",
              })}`,
            ),
          )
          const html = yield* Effect.promise(() => response.text())
          expect(response.status).toBe(200)
          expect(html.includes("OpenCode is now connected to ChatGPT.")).toBe(true)
          expect(servers[0].listening).toBe(false)
          expect(yield* stored.get(input.providerID)).toMatchObject({ type: "api", key: "fixture-existing" })
          if (action === "dispose") yield* Effect.promise(async () => hooks.dispose?.())
          const result = yield* auth.callback(input).pipe(Effect.exit)
          const credentials = yield* stored.get(input.providerID)
          console.log(
            JSON.stringify({
              action,
              browserStatus: response.status,
              callbackSuccess: Exit.isSuccess(result),
              credentials,
            }),
          )
          if (action === "success") {
            expect(Exit.isSuccess(result)).toBe(true)
            expect(credentials).toMatchObject({ type: "oauth", access: "fixture-access" })
            return
          }
          expect(Exit.isFailure(result)).toBe(true)
          expect(credentials).toMatchObject({ type: "api", key: "fixture-existing" })
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              LayerNode.compile(Auth.node),
              LayerNode.compile(ProviderAuth.node, [[Plugin.node, Layer.mock(Plugin.Service)({ list: () => list })]]),
            ),
          ),
        )
      }),
    30000,
  )
}
