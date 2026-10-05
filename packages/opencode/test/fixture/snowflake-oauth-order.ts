import { expect, mock, spyOn } from "bun:test"
import { createServer, Server } from "node:http"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { AuthOAuthResult, Hooks, PluginInput } from "@opencode-ai/plugin"
import { pollWithTimeout, testEffect } from "../lib/effect"

// Run only in the owned child process: opening a browser must never reach the OS.
await mock.module("open", () => ({ default: async () => undefined }))
const { SnowflakeCortexAuthPlugin } = await import("../../src/plugin/snowflake-cortex")
const { ProviderAuth } = await import("../../src/provider/auth")
const { Plugin } = await import("../../src/plugin")
const { Auth } = await import("../../src/auth")

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
const providerID = ProviderV2.ID.make("snowflake-cortex")
const input = { providerID, method: 0, inputs: { account: "fixture-account" } }

function services(hooks: Hooks) {
  const list = Effect.succeed([hooks])
  return LayerNode.compile(ProviderAuth.node, [[Plugin.node, Layer.mock(Plugin.Service)({ list: () => list })]])
}

function fixture(occupiedPort?: number) {
  return Effect.gen(function* () {
    const servers: Server[] = []
    const hooks: Hooks[] = []
    const results: AuthOAuthResult[] = []
    const listen = Server.prototype.listen
    const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      servers.push(this)
      return Reflect.apply(listen, this, [servers.length === 1 ? (occupiedPort ?? 0) : 0, ...args.slice(1)])
    })
    async function error(url: string, state?: string) {
      const address = servers.at(-1)?.address()
      if (!address || typeof address === "string") throw new Error("Owned callback server missing")
      const response = await fetch(
        `http://127.0.0.1:${address.port}/?${new URLSearchParams({
          state: state ?? new URL(url).searchParams.get("state")!,
          error: "access_denied",
        })}`,
      )
      await response.text()
      return response.status
    }
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const result of results) {
          if (servers.at(-1)?.listening) await error(result.url).catch(() => undefined)
        }
        await Promise.allSettled(
          results.map((result) => (result.method === "auto" ? result.callback() : result.callback(""))),
        )
        await Promise.all(hooks.map(async (hook) => hook.dispose?.()))
        spy.mockRestore()
        for (const server of servers) {
          server.closeAllConnections()
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      }),
    )
    return {
      servers,
      error,
      hooks: () =>
        Effect.promise(async () => {
          const hook = await SnowflakeCortexAuthPlugin({} as PluginInput)
          hooks.push(hook)
          const method = hook.auth?.methods[0]
          if (method?.type !== "oauth") throw new Error("Snowflake OAuth method missing")
          const authorize = method.authorize.bind(method)
          method.authorize = async (inputs) => {
            const result = await authorize(inputs)
            results.push(result)
            return result
          }
          return hook
        }),
    }
  })
}

function pkceGate(reject = false) {
  return Effect.gen(function* () {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    let first = true
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
          const result = await digest(algorithm, data)
          if (!first) return result
          first = false
          entered.resolve()
          await release.promise
          if (reject) throw new Error("Local PKCE fixture failure")
          return result
        }),
      ),
      (spy) =>
        Effect.sync(() => {
          release.resolve()
          spy.mockRestore()
        }),
    )
    return {
      entered: Effect.promise(() => entered.promise).pipe(Effect.timeout("5 seconds")),
      release: release.resolve,
    }
  })
}

it.instance("the current callback rejects wrong state and accepts cancellation", () =>
  Effect.gen(function* () {
    const setup = yield* fixture()
    const hooks = yield* setup.hooks()
    yield* Effect.gen(function* () {
      const auth = yield* ProviderAuth.Service
      expect((yield* auth.methods())[providerID]?.[0]?.type).toBe("oauth")
      const current = yield* auth.authorize(input)
      if (!current) throw new Error("Authorization missing")
      expect(yield* Effect.promise(() => setup.error(current.url, "wrong-state"))).toBe(400)
      expect(setup.servers[0].listening).toBe(true)
      expect(yield* Effect.promise(() => setup.error(current.url))).toBe(200)
      expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
      expect(setup.servers[0].listening).toBe(false)
    }).pipe(Effect.provide(services(hooks)))
  }),
)

for (const rejected of [false, true]) {
  it.instance(
    `a delayed PKCE ${rejected ? "rejection" : "result"} cannot replace the latest ProviderAuth attempt`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture()
        const hooks = yield* setup.hooks()
        const gate = yield* pkceGate(rejected)
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const old = yield* auth.authorize(input).pipe(Effect.exit, Effect.forkChild)
          yield* gate.entered
          const latest = yield* auth.authorize(input)
          if (!latest) throw new Error("Authorization missing")
          gate.release()
          expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true)
          expect(yield* Effect.promise(() => setup.error(latest.url))).toBe(200)
          expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
          expect(setup.servers[0].listening).toBe(false)
        }).pipe(Effect.provide(services(hooks)))
      }),
  )
}

for (const starting of [false, true]) {
  it.instance(`an older owner and callback cannot close the ${starting ? "starting" : "ready"} replacement`, () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      const previous = yield* setup.hooks()
      const current = yield* setup.hooks()
      const oldContext = yield* Layer.build(services(previous).pipe(Layer.fresh))
      const newContext = yield* Layer.build(services(current).pipe(Layer.fresh))
      const oldAuth = yield* ProviderAuth.Service.pipe(Effect.provide(oldContext))
      const newAuth = yield* ProviderAuth.Service.pipe(Effect.provide(newContext))
      expect(oldAuth).not.toBe(newAuth)
      yield* oldAuth.authorize(input)
      const old = yield* oldAuth.callback(input).pipe(Effect.exit, Effect.forkChild)
      const gate = starting ? yield* pkceGate() : undefined
      const next = yield* newAuth.authorize(input).pipe(Effect.forkChild)
      if (gate) {
        yield* gate.entered
        yield* Effect.promise(async () => previous.dispose?.())
        gate.release()
      }
      const latest = yield* Fiber.join(next)
      if (!latest) throw new Error("Authorization missing")
      yield* Effect.promise(async () => previous.dispose?.())
      expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true)
      expect(setup.servers[0].listening).toBe(true)
      expect(yield* Effect.promise(() => setup.error(latest.url))).toBe(200)
      expect(Exit.isFailure(yield* newAuth.callback(input).pipe(Effect.exit))).toBe(true)
    }),
  )
}

it.instance("a listener startup failure can be retried", () =>
  Effect.gen(function* () {
    const occupied = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<Server>((resolve) => {
            const server = createServer()
            server.listen(0, "127.0.0.1", () => resolve(server))
          }),
      ),
      (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
    const address = occupied.address()
    if (!address || typeof address === "string") throw new Error("Occupied callback port missing")
    const setup = yield* fixture(address.port)
    const hooks = yield* setup.hooks()
    yield* Effect.gen(function* () {
      const auth = yield* ProviderAuth.Service
      expect(Exit.isFailure(yield* auth.authorize(input).pipe(Effect.exit))).toBe(true)
      const latest = yield* auth.authorize(input)
      if (!latest) throw new Error("Authorization missing")
      expect(yield* Effect.promise(() => setup.error(latest.url))).toBe(200)
      expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
      expect(setup.servers).toHaveLength(2)
    }).pipe(Effect.provide(services(hooks)))
  }),
)

for (const stage of ["ready", "pkce"] as const) {
  it.instance(`disposing the current owner during ${stage} releases its callback listener`, () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      const hooks = yield* setup.hooks()
      const gate = stage === "pkce" ? yield* pkceGate() : undefined
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const authorizing = yield* auth.authorize(input).pipe(Effect.exit, Effect.forkChild)
        if (gate) yield* gate.entered
        if (!gate) expect(Exit.isSuccess(yield* Fiber.join(authorizing))).toBe(true)
        yield* Effect.promise(async () => hooks.dispose?.())
        gate?.release()
        const result = yield* Fiber.join(authorizing)
        expect(setup.servers[0].listening).toBe(false)
        if (gate) expect(Exit.isFailure(result)).toBe(true)
        expect(Exit.isFailure(yield* auth.authorize(input).pipe(Effect.exit))).toBe(true)
      }).pipe(Effect.provide(services(hooks)))
    }),
  )
}

for (const action of ["success", "dispose", "supersede", "resolved-dispose"] as const) {
  it.instance(`an in-flight token exchange honors ${action}`, () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      const hooks = yield* setup.hooks()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const signals: AbortSignal[] = []
      const requests: URLSearchParams[] = []
      const upstream = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
              requests.push(new URLSearchParams(await request.text()))
              entered.resolve()
              await release.promise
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
            release.resolve()
            await server.stop(true)
          }),
      )
      const originalFetch = fetch
      // The production exchange has a fixed endpoint; only this owned process redirects it to real local HTTP.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(
              (input: RequestInfo | URL, init?: RequestInit) => {
                const url = input instanceof Request ? input.url : String(input)
                if (url === "https://fixture-account.snowflakecomputing.com/oauth/token-request" && init?.signal)
                  signals.push(init.signal)
                return originalFetch(
                  url === "https://fixture-account.snowflakecomputing.com/oauth/token-request" ? upstream.url : input,
                  init,
                )
              },
              { preconnect: originalFetch.preconnect },
            ),
          ),
        ),
        (spy) =>
          Effect.sync(() => {
            release.resolve()
            spy.mockRestore()
          }),
      )
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const stored = yield* Auth.Service
        yield* stored.set(providerID, { type: "api", key: "fixture-existing" })
        const current = yield* auth.authorize(input)
        if (!current) throw new Error("Authorization missing")
        const callback =
          action === "resolved-dispose" ? undefined : yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
        const browser = yield* Effect.promise(async () => {
          const response = await fetch(
            `${new URL(current.url).searchParams.get("redirect_uri")}?${new URLSearchParams({
              state: new URL(current.url).searchParams.get("state")!,
              code: "fixture-code",
            })}`,
          )
          return { status: response.status, html: await response.text() }
        }).pipe(Effect.forkChild)
        yield* Effect.promise(() => entered.promise).pipe(Effect.timeout("5 seconds"))
        expect(yield* Effect.promise(() => setup.error(current.url))).toBe(400)
        expect(requests).toHaveLength(1)
        expect(requests[0].get("grant_type")).toBe("authorization_code")
        expect(requests[0].get("redirect_uri")).toBe(new URL(current.url).searchParams.get("redirect_uri"))
        expect(requests[0].get("code_verifier")).toHaveLength(64)
        if (action === "dispose") yield* Effect.promise(async () => hooks.dispose?.())
        const next = action === "supersede" ? yield* auth.authorize(input) : undefined
        if (action === "dispose" || action === "supersede") expect(signals[0].aborted).toBe(true)
        release.resolve()
        const response = yield* Fiber.join(browser)
        expect(response.status).toBe(action === "success" || action === "resolved-dispose" ? 200 : 400)
        expect(response.html.includes("Authorization successful")).toBe(
          action === "success" || action === "resolved-dispose",
        )
        if (action === "resolved-dispose") {
          yield* pollWithTimeout(
            Effect.sync(() => (setup.servers[0].listening ? undefined : true)),
            "exchange did not finish",
          )
          yield* Effect.promise(async () => hooks.dispose?.())
        }
        expect(Exit.isSuccess(yield* callback ? Fiber.join(callback) : auth.callback(input).pipe(Effect.exit))).toBe(
          action === "success",
        )
        expect(yield* stored.get(providerID)).toMatchObject(
          action === "success"
            ? { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", accountId: "fixture-account" }
            : { type: "api", key: "fixture-existing" },
        )
        if (next) {
          expect(setup.servers[0].listening).toBe(true)
          expect(yield* Effect.promise(() => setup.error(next.url))).toBe(200)
          expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
        }
        expect(setup.servers[0].listening).toBe(false)
      }).pipe(Effect.provide(Layer.mergeAll(services(hooks), LayerNode.compile(Auth.node))))
    }),
  )
}

// Last case also ensures the baseline's unowned listener cannot affect another case.
it.instance("a rejected PKCE calculation releases the listener and allows retry", () =>
  Effect.gen(function* () {
    const setup = yield* fixture()
    const hooks = yield* setup.hooks()
    const gate = yield* pkceGate(true)
    yield* Effect.gen(function* () {
      const auth = yield* ProviderAuth.Service
      const failed = yield* auth.authorize(input).pipe(Effect.exit, Effect.forkChild)
      yield* gate.entered
      gate.release()
      expect(Exit.isFailure(yield* Fiber.join(failed))).toBe(true)
      expect(setup.servers[0].listening).toBe(false)
      const latest = yield* auth.authorize(input)
      if (!latest) throw new Error("Authorization missing")
      expect(yield* Effect.promise(() => setup.error(latest.url))).toBe(200)
      expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
      expect(setup.servers).toHaveLength(2)
    }).pipe(Effect.provide(services(hooks)))
  }),
)
