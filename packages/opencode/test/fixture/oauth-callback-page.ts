import { expect, mock, spyOn } from "bun:test"
import { Server, type ServerResponse } from "node:http"
import { createConnection } from "node:net"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { AuthOAuthResult, Hooks, PluginInput } from "@opencode-ai/plugin"
import { pollWithTimeout, testEffect } from "../lib/effect"

// Browser and transport seams are replaced only in this dedicated child process.
await mock.module("open", () => ({ default: async () => undefined }))
const { SnowflakeCortexAuthPlugin } = await import("../../src/plugin/snowflake-cortex")
const { CodexAuthPlugin } = await import("../../src/plugin/openai/codex")
const { XaiAuthPlugin } = await import("../../src/plugin/xai")
const { ProviderAuth } = await import("../../src/provider/auth")
const { Plugin } = await import("../../src/plugin")
const { Auth } = await import("../../src/auth")

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
const providers = [
  {
    name: "Snowflake",
    id: "snowflake-cortex",
    plugin: SnowflakeCortexAuthPlugin,
    endpoint: "https://fixture-account.snowflakecomputing.com/oauth/token-request",
    route: "/",
  },
  {
    name: "ChatGPT",
    id: "openai",
    plugin: CodexAuthPlugin,
    endpoint: "https://auth.openai.com/oauth/token",
    route: "/auth/callback",
  },
  { name: "xAI", id: "xai", plugin: XaiAuthPlugin, endpoint: "https://auth.x.ai/oauth2/token", route: "/callback" },
]
type Provider = (typeof providers)[number]
type ResponseKind =
  | "valid"
  | "no-expiry"
  | "http-401"
  | "http-503"
  | "json"
  | "body"
  | "empty"
  | "missing-access"
  | "missing-refresh"
  | "invalid-access"
  | "invalid-refresh"
  | "empty-access"
  | "empty-refresh"
  | "whitespace-access"

function fixture(provider: Provider, kind: ResponseKind = "valid", ignoreAbort = false) {
  return Effect.gen(function* () {
    const servers: Server[] = []
    const responses: ServerResponse[] = []
    const results: AuthOAuthResult[] = []
    const signals: AbortSignal[] = []
    const requests: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<void>()
    const listen = Server.prototype.listen
    const listener = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      servers.push(this)
      this.on("request", (request, response) => {
        if (new URL(request.url ?? "/", "http://127.0.0.1").searchParams.has("code")) responses.push(response)
      })
      return Reflect.apply(listen, this, [0, ...args.slice(1)])
    })
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const code = new URLSearchParams(await request.text()).get("code") ?? ""
        requests.push(code)
        if (code === "second")
          return Response.json({ access_token: "second-access", refresh_token: "second-refresh", expires_in: 600 })
        entered.resolve()
        const tokens = {
          access_token:
            kind === "missing-access"
              ? undefined
              : kind === "invalid-access"
                ? 42
                : kind === "empty-access"
                  ? ""
                  : kind === "whitespace-access"
                    ? " \t "
                    : "fixture-access",
          refresh_token:
            kind === "missing-refresh"
              ? undefined
              : kind === "invalid-refresh"
                ? 42
                : kind === "empty-refresh"
                  ? ""
                  : "fixture-refresh",
          ...(kind === "no-expiry" ? {} : { expires_in: 600 }),
        }
        if (kind === "body")
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode('{"access_token":'))
                await release.promise
                controller.enqueue(new TextEncoder().encode(JSON.stringify(tokens).slice('{"access_token":'.length)))
                controller.close()
                completed.resolve()
              },
            }),
            { headers: { "content-type": "application/json" } },
          )
        await release.promise
        completed.resolve()
        if (kind.startsWith("http-"))
          return new Response("fixture-upstream-secret-marker", { status: kind === "http-401" ? 401 : 503 })
        if (kind === "json")
          return new Response("{fixture-upstream-secret-marker", { headers: { "content-type": "application/json" } })
        return Response.json(kind === "empty" ? {} : tokens)
      },
    })
    const originalFetch = fetch
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input)
          if (url !== provider.endpoint) return originalFetch(input, init)
          if (init?.signal) signals.push(init.signal)
          return originalFetch(upstream.url, ignoreAbort ? { ...init, signal: undefined } : init)
        },
        { preconnect: originalFetch.preconnect },
      ),
    )
    const hooks = yield* Effect.promise(() => provider.plugin({} as PluginInput))
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("Browser OAuth method missing")
    const authorize = method.authorize.bind(method)
    method.authorize = async (inputs) => {
      const result = await authorize(inputs)
      results.push(result)
      return result
    }
    async function callback(url: string, code = "first", signal?: AbortSignal) {
      const address = servers.at(-1)?.address()
      if (!address || typeof address === "string") throw new Error("Owned callback listener missing")
      const response = await fetch(
        `http://127.0.0.1:${address.port}${provider.route}?${new URLSearchParams({ state: new URL(url).searchParams.get("state")!, code })}`,
        { signal },
      )
      return { status: response.status, html: await response.text() }
    }
    function connect(url: string) {
      const address = servers.at(-1)?.address()
      if (!address || typeof address === "string") throw new Error("Owned callback listener missing")
      const socket = createConnection(address.port, "127.0.0.1", () => {
        socket.write(
          `GET ${provider.route}?${new URLSearchParams({ state: new URL(url).searchParams.get("state")!, code: "first" })} HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nConnection: close\r\n\r\n`,
        )
      })
      return socket
    }
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        release.resolve()
        await hooks.dispose?.()
        for (const result of results) {
          const address = servers.at(-1)?.address()
          if (!address || typeof address === "string") continue
          await fetch(
            `http://127.0.0.1:${address.port}${provider.route}?${new URLSearchParams({ state: new URL(result.url).searchParams.get("state")!, error: "access_denied" })}`,
          )
            .then((response) => response.text())
            .catch(() => undefined)
        }
        await Promise.allSettled(
          results.map((result) => (result.method === "auto" ? result.callback() : result.callback(""))),
        )
        transport.mockRestore()
        listener.mockRestore()
        await upstream.stop(true)
        for (const server of servers) {
          server.closeAllConnections()
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      }),
    )
    return {
      hooks,
      servers,
      responses,
      signals,
      requests,
      callback,
      connect,
      release: release.resolve,
      entered: Effect.promise(() => entered.promise).pipe(Effect.timeout("5 seconds")),
      completed: Effect.promise(() => completed.promise).pipe(Effect.timeout("5 seconds")),
    }
  })
}

function services(hooks: Hooks) {
  const list = Effect.succeed([hooks])
  return Layer.mergeAll(
    LayerNode.compile(Auth.node),
    LayerNode.compile(ProviderAuth.node, [[Plugin.node, Layer.mock(Plugin.Service)({ list: () => list })]]),
  )
}

for (const provider of providers) {
  const input = { providerID: ProviderV2.ID.make(provider.id), method: 0, inputs: { account: "fixture-account" } }
  for (const kind of [
    "valid",
    "no-expiry",
    "body",
    "http-401",
    "http-503",
    "json",
    "empty",
    "missing-access",
    "missing-refresh",
    "invalid-access",
    "invalid-refresh",
    "empty-access",
    "empty-refresh",
    "whitespace-access",
  ] as const) {
    it.instance(`${provider.name} browser page follows ${kind} token exchange`, () =>
      Effect.gen(function* () {
        const setup = yield* fixture(provider, kind)
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          yield* stored.set(input.providerID, { type: "api", key: "fixture-existing" })
          const current = yield* auth.authorize(input)
          if (!current) throw new Error("Authorization missing")
          const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          const browser = yield* Effect.promise(() => setup.callback(current.url)).pipe(Effect.forkChild)
          yield* setup.entered
          const premature = setup.responses[0].headersSent
          if (kind === "valid") {
            const duplicate = yield* Effect.promise(() => setup.callback(current.url))
            expect(duplicate.status).toBe(400)
            expect(duplicate.html).toContain("Authorization failed")
            expect(setup.requests).toEqual(["first"])
          }
          setup.release()
          const response = yield* Fiber.join(browser)
          const result = yield* Fiber.join(callback)
          const success = kind === "valid" || kind === "body" || kind === "no-expiry"
          expect(response.status).toBe(success ? 200 : 400)
          expect(response.html.includes("Authorization successful")).toBe(success)
          expect(response.html.includes("Authorization failed")).toBe(!success)
          expect(response.html.includes("window.close()")).toBe(success)
          expect(response.html).not.toContain("fixture-upstream-secret-marker")
          expect(Exit.isSuccess(result)).toBe(success)
          expect(yield* stored.get(input.providerID)).toMatchObject(
            success
              ? { type: "oauth", access: "fixture-access", refresh: "fixture-refresh" }
              : { type: "api", key: "fixture-existing" },
          )
          expect(setup.servers[0].listening).toBe(false)
          expect(premature).toBe(false)
          if (kind === "no-expiry") {
            const credentials = yield* stored.get(input.providerID)
            if (credentials?.type !== "oauth") throw new Error("OAuth credentials missing")
            const lifetime = provider.id === "snowflake-cortex" ? 600_000 : 3_600_000
            expect(credentials.expires).toBeGreaterThan(Date.now() + lifetime - 100_000)
            expect(credentials.expires).toBeLessThanOrEqual(Date.now() + lifetime)
          }
          if (!success) {
            const retry = yield* auth.authorize(input)
            if (!retry) throw new Error("Retry authorization missing")
            const fresh = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
            const page = yield* Effect.promise(() => setup.callback(retry.url, "second"))
            expect(page.status).toBe(200)
            expect(Exit.isSuccess(yield* Fiber.join(fresh))).toBe(true)
            expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "second-access" })
            expect(setup.servers.at(-1)?.listening).toBe(false)
          }
        }).pipe(Effect.provide(services(setup.hooks)))
      }),
    )
  }
  for (const action of [
    ...(provider.id !== "snowflake-cortex" ? (["cancel"] as const) : []),
    "timeout",
    "body-timeout",
    "disconnect",
    "old-disconnect",
    "supersede",
    "late",
    ...(provider.id !== "xai" ? (["dispose"] as const) : []),
  ] as const) {
    it.instance(`${provider.name} browser page preserves ${action} exchange outcome`, () =>
      Effect.gen(function* () {
        const setup = yield* fixture(
          provider,
          action === "body-timeout" ? "body" : "valid",
          action === "late" || action === "old-disconnect",
        )
        const timers: Array<() => void> = []
        if (action === "timeout" || action === "body-timeout") {
          const original = setTimeout
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              spyOn(globalThis, "setTimeout").mockImplementation(
                Object.assign((...args: Parameters<typeof setTimeout>) => {
                  const callback = args[0]
                  if (args[1] === 300_000 && typeof callback === "function")
                    timers.push(() => Reflect.apply(callback, undefined, args.slice(2)))
                  return original(...args)
                }, original),
              ),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          )
        }
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          yield* stored.set(input.providerID, { type: "api", key: "fixture-existing" })
          const current = yield* auth.authorize(input)
          if (!current) throw new Error("Authorization missing")
          const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          const socket =
            action === "disconnect" || action === "old-disconnect"
              ? yield* Effect.acquireRelease(
                  Effect.sync(() => setup.connect(current.url)),
                  (socket) =>
                    Effect.sync(() => {
                      socket.destroy()
                    }),
                )
              : undefined
          const browser = socket
            ? undefined
            : yield* Effect.tryPromise(() => setup.callback(current.url)).pipe(Effect.exit, Effect.forkChild)
          yield* setup.entered
          if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
          if (action === "timeout" || action === "body-timeout") {
            expect(timers).toHaveLength(1)
            timers[0]()
          }
          if (action === "disconnect") {
            socket!.destroy()
            yield* pollWithTimeout(
              Effect.sync(() => (setup.signals[0]?.aborted ? true : undefined)),
              "browser disconnect did not cancel exchange",
            )
          }
          if (action === "cancel") {
            const address = setup.servers[0].address()
            if (!address || typeof address === "string") throw new Error("Callback listener missing")
            const response = yield* Effect.promise(() =>
              fetch(
                `http://127.0.0.1:${address.port}/cancel?${new URLSearchParams({ state: new URL(current.url).searchParams.get("state")! })}`,
              ),
            )
            yield* Effect.promise(() => response.text())
            expect(response.status).toBe(200)
          }
          const next =
            action === "supersede" || action === "late" || action === "old-disconnect"
              ? yield* auth.authorize(input)
              : undefined
          if (action === "old-disconnect")
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  socket!.once("close", () => resolve())
                  socket!.destroy()
                }),
            )
          setup.release()
          const response = browser ? yield* Fiber.join(browser) : undefined
          expect(Exit.isFailure(yield* Fiber.join(callback))).toBe(true)
          expect(yield* stored.get(input.providerID)).toMatchObject({ type: "api", key: "fixture-existing" })
          if (response) {
            if (Exit.isFailure(response)) throw new Error("Browser error page was not delivered")
            expect(response.value.status).toBe(400)
            expect(response.value.html).toContain("Authorization failed")
            expect(response.value.html).not.toContain("Authorization successful")
          }
          expect(setup.signals[0]?.aborted).toBe(true)
          if (next) {
            yield* setup.completed
            expect(setup.servers[0].listening).toBe(true)
            const fresh = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
            const page = yield* Effect.promise(() => setup.callback(next.url, "second"))
            expect(page.status).toBe(200)
            expect(page.html).toContain("Authorization successful")
            expect(Exit.isSuccess(yield* Fiber.join(fresh))).toBe(true)
            expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "second-access" })
          }
          expect(setup.servers.at(-1)?.listening).toBe(false)
          if (!next && action !== "dispose") {
            const retry = yield* auth.authorize(input)
            if (!retry) throw new Error("Retry authorization missing")
            const fresh = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
            const page = yield* Effect.promise(() => setup.callback(retry.url, "second"))
            expect(page.status).toBe(200)
            expect(Exit.isSuccess(yield* Fiber.join(fresh))).toBe(true)
            expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "second-access" })
            expect(setup.servers.at(-1)?.listening).toBe(false)
          }
        }).pipe(Effect.provide(services(setup.hooks)))
      }),
    )
  }
  if (provider.id === "xai")
    it.instance("xAI rejects a previous attempt's cancellation without closing the replacement", () =>
      Effect.gen(function* () {
        const setup = yield* fixture(provider)
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const previous = yield* auth.authorize(input)
          const current = yield* auth.authorize(input)
          if (!previous || !current) throw new Error("Authorization missing")
          const address = setup.servers[0].address()
          if (!address || typeof address === "string") throw new Error("Callback listener missing")
          for (const state of [new URL(previous.url).searchParams.get("state")!, undefined]) {
            const query = state ? `?${new URLSearchParams({ state })}` : ""
            const response = yield* Effect.promise(() => fetch(`http://127.0.0.1:${address.port}/cancel${query}`))
            yield* Effect.promise(() => response.text())
            expect(response.status).toBe(400)
            expect(setup.servers[0].listening).toBe(true)
          }
          const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          const page = yield* Effect.promise(() => setup.callback(current.url, "second"))
          expect(page.status).toBe(200)
          expect(Exit.isSuccess(yield* Fiber.join(callback))).toBe(true)
          expect(setup.servers[0].listening).toBe(false)
        }).pipe(Effect.provide(services(setup.hooks)))
      }),
    )
}
