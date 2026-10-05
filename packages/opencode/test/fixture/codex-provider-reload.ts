import { expect, spyOn } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { testEffect } from "../lib/effect"
import { TestConfig } from "./config"
import { TestInstance } from "./fixture"
import { Config } from "../../src/config/config"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { InstanceStore } from "../../src/project/instance-store"
import { Plugin } from "../../src/plugin"
import { ProviderAuth } from "../../src/provider/auth"
import { Auth } from "../../src/auth"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
for (const action of ["instance-dispose", "plugin-reload"] as const) {
  it.instance(
    `Actual Codex lifecycle: ${action}`,
    () =>
      Effect.gen(function* () {
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const calls: string[] = []
        const signals: AbortSignal[] = []
        const transports: Promise<unknown>[] = []
        let issued = 0
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const pathname = new URL(request.url).pathname
            const body = await request.text()
            calls.push(pathname)
            if (pathname.endsWith("/usercode"))
              return Response.json({ device_auth_id: String(++issued), user_code: "fixture-code", interval: "1" })
            if (pathname === "/oauth/token")
              return Response.json({
                access_token: "fixture-access",
                refresh_token: "fixture-refresh",
                expires_in: 600,
              })
            if (JSON.parse(body).device_auth_id === "1") {
              entered.resolve()
              await release.promise
            }
            return Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" })
          },
        })
        const realFetch = fetch
        const transport = spyOn(globalThis, "fetch").mockImplementation(
          Object.assign(
            (request: RequestInfo | URL, init?: RequestInit) => {
              const url = new URL(request instanceof Request ? request.url : String(request))
              if (
                url.origin !== "https://auth.openai.com" ||
                !["/api/accounts/deviceauth/usercode", "/api/accounts/deviceauth/token", "/oauth/token"].includes(
                  url.pathname,
                )
              ) {
                throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`)
              }
              if (init?.signal) signals.push(init.signal)
              const response = realFetch(new URL(url.pathname, server.url), init)
              transports.push(
                response.then(
                  () => undefined,
                  () => undefined,
                ),
              )
              return response
            },
            { preconnect: realFetch.preconnect },
          ),
        )
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            release.resolve()
            try {
              await Promise.all(transports)
            } finally {
              transport.mockRestore()
              await server.stop(true)
            }
          }).pipe(Effect.timeout("5 seconds"), Effect.orDie),
        )
        const directory = (yield* TestInstance).directory
        const instances = yield* InstanceStore.Service
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          const plugins = yield* Plugin.Service
          const input = { providerID: ProviderV2.ID.make("openai"), method: 1 }
          const original = { type: "api" as const, key: "fixture-existing" }
          expect((yield* auth.methods())[input.providerID]?.[1]?.label).toContain("headless")
          const before = (yield* plugins.list()).find((hook) => hook.auth?.provider === "openai")
          expect(before).toBeDefined()
          yield* stored.set(input.providerID, original)
          yield* auth.authorize(input)
          const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          yield* Effect.promise(() => entered.promise).pipe(Effect.timeout("5 seconds"))
          if (action === "instance-dispose")
            yield* instances.disposeDirectory(directory).pipe(Effect.timeout("5 seconds"))
          if (action === "plugin-reload") yield* plugins.reload().pipe(Effect.timeout("5 seconds"))
          expect(Exit.isFailure(yield* Fiber.join(callback).pipe(Effect.timeout("5 seconds")))).toBe(true)
          expect(signals.some((signal) => signal.aborted)).toBe(true)
          expect(yield* stored.get(input.providerID)).toEqual(original)
          expect(calls.filter((route) => route === "/oauth/token")).toHaveLength(0)
          release.resolve()
          if (action === "instance-dispose") yield* instances.load({ directory })
          const after = (yield* plugins.list()).find((hook) => hook.auth?.provider === "openai")
          expect(after).not.toBe(before)
          const restarted = yield* auth.authorize(input).pipe(Effect.exit)
          console.log(
            JSON.stringify({
              action,
              hooksReplaced: after !== before,
              oldCallbackFailed: true,
              aborted: signals.some((signal) => signal.aborted),
              restarted: Exit.isSuccess(restarted),
              calls,
              rssBytes: process.memoryUsage().rss,
            }),
          )
          expect(Exit.isSuccess(restarted)).toBe(true)
          yield* auth.callback(input)
          expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "fixture-access" })
        }).pipe(
          Effect.provide(
            LayerNode.compile(LayerNode.group([Auth.node, Plugin.node, ProviderAuth.node]), [
              [Config.node, TestConfig.layer()],
              [RuntimeFlags.node, RuntimeFlags.layer({ pure: true })],
            ]),
          ),
        )
      }),
    15000,
  )
}
