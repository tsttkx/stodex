import { expect, mock, spyOn } from "bun:test"
import timers from "node:timers/promises"
import type { TimerOptions } from "node:timers"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { testEffect } from "../lib/effect"

// This fixture runs only in an owned child. The observer delegates to native sleep;
// it neither supplies a fake clock nor duplicates the device polling algorithm.
const nativeSleep = timers.setTimeout
let observeSleep: ((delay: number | undefined, signal: AbortSignal | undefined) => void) | undefined
await mock.module("node:timers/promises", () => ({
  ...timers,
  setTimeout: <T = void>(delay?: number, value?: T, options?: TimerOptions) => {
    const result = nativeSleep(delay, value, options)
    observeSleep?.(delay, options?.signal)
    return result
  },
}))
const { CodexAuthPlugin } = await import("../../src/plugin/openai/codex")
const { ProviderAuth } = await import("../../src/provider/auth")
const { Plugin } = await import("../../src/plugin")
const { Auth } = await import("../../src/auth")

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
const input = { providerID: ProviderV2.ID.make("openai"), method: 1 }
const original = { type: "api" as const, key: "fixture-existing" }
const routes = [
  ["usercode", "/api/accounts/deviceauth/usercode"],
  ["poll", "/api/accounts/deviceauth/token"],
  ["exchange", "/oauth/token"],
] as const
type Stage = (typeof routes)[number][0]
type Phase = "headers" | "body"

async function bounded<T>(promise: Promise<T>, label: string, milliseconds = 5000) {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new Error(`Timed out: ${label}`)), milliseconds)
  return Promise.race([promise, expired.promise]).finally(() => clearTimeout(timer))
}

function services(hooks: Hooks) {
  const list = Effect.succeed([hooks])
  return Layer.mergeAll(
    LayerNode.compile(Auth.node),
    LayerNode.compile(ProviderAuth.node, [[Plugin.node, Layer.mock(Plugin.Service)({ list: () => list })]]),
  )
}

function fixture(
  options: {
    stage?: Stage
    phase?: Phase
    ignoreAbort?: boolean
    pending?: 403 | 404
  } = {},
) {
  return Effect.gen(function* () {
    const entered = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<void>()
    const sleeping = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const invocations: Promise<unknown>[] = []
    const authorizations: Promise<unknown>[] = []
    const hooks: Hooks[] = []
    const calls: { stage: Stage; flow: string; body: string }[] = []
    const signals: { stage: Stage; signal: AbortSignal }[] = []
    const sleeps: { delay: number | undefined; signal: AbortSignal | undefined }[] = []
    const reads: ReturnType<typeof spyOn>[] = []
    let closing = false
    let issued = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const stage = routes.find((entry) => entry[1] === new URL(request.url).pathname)?.[0]
        if (!stage) return new Response("Unexpected fixture route", { status: 404 })
        const body = await request.text()
        const flow =
          stage === "usercode"
            ? String(++issued)
            : stage === "poll"
              ? String(JSON.parse(body).device_auth_id)
              : (new URLSearchParams(body).get("code") ?? "")
        calls.push({ stage, flow, body })
        const payload = JSON.stringify(
          stage === "usercode"
            ? { device_auth_id: flow, user_code: `code-${flow}`, interval: "1" }
            : stage === "poll"
              ? { authorization_code: flow, code_verifier: `verifier-${flow}` }
              : { access_token: `access-${flow}`, refresh_token: `refresh-${flow}`, expires_in: 600 },
        )
        if (
          stage === "poll" &&
          options.pending &&
          flow === "1" &&
          calls.filter((call) => call.stage === "poll" && call.flow === "1").length === 1
        ) {
          return new Response("pending", { status: options.pending })
        }
        if (flow === "1" && stage === options.stage && !closing) {
          entered.resolve()
          if (options.phase === "body") {
            let cancelled = false
            return new Response(
              new ReadableStream({
                async start(controller) {
                  controller.enqueue(new TextEncoder().encode(payload.slice(0, 2)))
                  await release.promise
                  if (cancelled) return
                  controller.enqueue(new TextEncoder().encode(payload.slice(2)))
                  controller.close()
                },
                cancel() {
                  cancelled = true
                },
              }),
              { headers: { "content-type": "application/json" } },
            )
          }
          await release.promise
        }
        return new Response(payload, { headers: { "content-type": "application/json" } })
      },
    })
    const realFetch = fetch
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (request: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(request instanceof Request ? request.url : String(request))
          if (url.hostname === "127.0.0.1") return realFetch(request, init)
          const stage = routes.find((entry) => entry[1] === url.pathname)?.[0]
          if (url.origin !== "https://auth.openai.com" || !stage)
            throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`)
          if (init?.signal) signals.push({ stage, signal: init.signal })
          const response = await realFetch(
            new URL(url.pathname, upstream.url),
            options.ignoreAbort ? { ...init, signal: undefined } : init,
          )
          if (options.phase === "body" && stage === options.stage) {
            const json = response.json.bind(response)
            reads.push(
              spyOn(response, "json").mockImplementation(() => {
                const result = json()
                reading.resolve()
                return result
              }),
            )
          }
          return response
        },
        { preconnect: realFetch.preconnect },
      ),
    )
    observeSleep = (delay, signal) => {
      if (delay !== 4000) return
      sleeps.push({ delay, signal })
      sleeping.resolve()
    }
    async function create() {
      const instance = await CodexAuthPlugin({} as PluginInput)
      hooks.push(instance)
      const method = instance.auth?.methods[1]
      if (method?.type !== "oauth") throw new Error("Missing Codex headless method")
      const authorize = method.authorize.bind(method)
      method.authorize = async (inputs) => {
        const promise = authorize(inputs)
        authorizations.push(
          promise.then(
            () => undefined,
            () => undefined,
          ),
        )
        const result = await promise
        if (result.method !== "auto") throw new Error("Expected automatic headless result")
        const callback = result.callback.bind(result)
        return {
          ...result,
          callback: (...args: Parameters<typeof callback>) => {
            const promise = callback(...args)
            invocations.push(
              promise.then(
                () => undefined,
                () => undefined,
              ),
            )
            return promise
          },
        }
      }
      return instance
    }
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        closing = true
        release.resolve()
        try {
          try {
            const disposed = await bounded(
              Promise.allSettled(hooks.map(async (hook) => hook.dispose?.())),
              "plugin disposal cleanup",
            )
            const failed = disposed.find((result) => result.status === "rejected")
            if (failed?.status === "rejected") throw failed.reason
          } finally {
            await bounded(
              Promise.all([...authorizations, ...invocations]),
              "underlying authorizations/callbacks cleanup",
              8000,
            )
          }
        } finally {
          observeSleep = undefined
          reads.forEach((spy) => spy.mockRestore())
          transport.mockRestore()
          await upstream.stop(true)
        }
      }),
    )
    return {
      hooks: yield* Effect.promise(create),
      create,
      calls,
      signals,
      sleeps,
      release: release.resolve,
      ready: Effect.promise(() =>
        bounded(options.phase === "body" ? reading.promise : entered.promise, "held actual request/body"),
      ),
      waiting: Effect.promise(() => bounded(sleeping.promise, "native polling wait")),
      settled: () => Effect.promise(() => bounded(Promise.all(invocations), "actual callbacks completion")),
    }
  })
}

// Includes the six previously captured poll headers/body cases unchanged in meaning.
for (const stage of ["poll", "exchange"] as const) {
  for (const phase of ["headers", "body"] as const) {
    for (const action of ["success", "interrupt", "dispose"] as const) {
      it.instance(
        `Codex device ${stage} ${phase}: ${action}`,
        () =>
          Effect.gen(function* () {
            const setup = yield* fixture({ stage, phase })
            yield* Effect.gen(function* () {
              const auth = yield* ProviderAuth.Service
              const stored = yield* Auth.Service
              expect((yield* auth.methods())[input.providerID]?.[1]?.label).toContain("headless")
              yield* stored.set(input.providerID, original)
              yield* auth.authorize(input)
              const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
              yield* setup.ready
              if (action === "interrupt") yield* Fiber.interrupt(callback)
              if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
              if (action !== "success") {
                expect(setup.signals.some((entry) => entry.stage === stage && entry.signal.aborted)).toBe(true)
                // Actual abort should settle without receiving the withheld HTTP data.
                yield* setup.settled()
              }
              setup.release()
              yield* setup.settled()
              const result = action === "interrupt" ? undefined : yield* Fiber.join(callback)
              if (action === "success") {
                expect(result && Exit.isSuccess(result)).toBe(true)
                expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "access-1" })
                expect(setup.calls.filter((call) => call.stage === "exchange")).toHaveLength(1)
                expect(
                  new URLSearchParams(setup.calls.find((call) => call.stage === "exchange")!.body).get("code_verifier"),
                ).toBe("verifier-1")
                return
              }
              if (result) expect(Exit.isFailure(result)).toBe(true)
              expect(yield* stored.get(input.providerID)).toEqual(original)
              expect(setup.calls.filter((call) => call.stage === "exchange")).toHaveLength(stage === "exchange" ? 1 : 0)
              if (action === "interrupt") {
                yield* auth.authorize(input)
                yield* auth.callback(input)
                expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "access-2" })
              }
            }).pipe(Effect.provide(services(setup.hooks)))
          }),
        30000,
      )
    }
  }
}

for (const stage of ["poll", "exchange"] as const) {
  for (const phase of ["headers", "body"] as const) {
    for (const action of ["interrupt", "dispose"] as const) {
      it.instance(
        `Codex device ignores late ${stage} ${phase} after ${action}`,
        () =>
          Effect.gen(function* () {
            const setup = yield* fixture({ stage, phase, ignoreAbort: true })
            yield* Effect.gen(function* () {
              const auth = yield* ProviderAuth.Service
              const stored = yield* Auth.Service
              yield* stored.set(input.providerID, original)
              yield* auth.authorize(input)
              const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
              yield* setup.ready
              if (action === "interrupt") yield* Fiber.interrupt(callback)
              if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
              setup.release()
              yield* setup.settled()
              if (action === "dispose") expect(Exit.isFailure(yield* Fiber.join(callback))).toBe(true)
              expect(yield* stored.get(input.providerID)).toEqual(original)
              expect(setup.calls.filter((call) => call.stage === "exchange")).toHaveLength(stage === "exchange" ? 1 : 0)
              expect(setup.signals.some((entry) => entry.signal.aborted)).toBe(true)
            }).pipe(Effect.provide(services(setup.hooks)))
          }),
        30000,
      )
    }
  }
}

for (const pending of [403, 404] as const) {
  for (const action of ["success", "interrupt", "dispose"] as const) {
    it.instance(
      `Codex device ${pending} native wait: ${action}`,
      () =>
        Effect.gen(function* () {
          const setup = yield* fixture({ pending })
          yield* Effect.gen(function* () {
            const auth = yield* ProviderAuth.Service
            const stored = yield* Auth.Service
            yield* stored.set(input.providerID, original)
            yield* auth.authorize(input)
            const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
            yield* setup.waiting
            expect(setup.sleeps[0].delay).toBe(4000)
            if (action === "interrupt") yield* Fiber.interrupt(callback)
            if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
            if (action !== "success") expect(setup.sleeps[0].signal?.aborted).toBe(true)
            yield* setup.settled()
            const result = action === "interrupt" ? undefined : yield* Fiber.join(callback)
            if (action === "success") {
              expect(result && Exit.isSuccess(result)).toBe(true)
              expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "access-1" })
              expect(setup.calls.filter((call) => call.stage === "poll")).toHaveLength(2)
              return
            }
            if (result) expect(Exit.isFailure(result)).toBe(true)
            expect(yield* stored.get(input.providerID)).toEqual(original)
            expect(setup.calls.filter((call) => call.stage === "poll")).toHaveLength(1)
            expect(setup.calls.filter((call) => call.stage === "exchange")).toHaveLength(0)
          }).pipe(Effect.provide(services(setup.hooks)))
        }),
      30000,
    )
  }
}

for (const phase of ["headers", "body"] as const) {
  it.instance(
    `Codex dispose during initial usercode ${phase}`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ stage: "usercode", phase })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          yield* stored.set(input.providerID, original)
          const authorization = yield* auth.authorize(input).pipe(Effect.exit, Effect.forkChild)
          yield* setup.ready
          yield* Effect.promise(async () => setup.hooks.dispose?.())
          expect(setup.signals.some((entry) => entry.stage === "usercode" && entry.signal.aborted)).toBe(true)
          expect(Exit.isFailure(yield* Fiber.join(authorization).pipe(Effect.timeout("5 seconds")))).toBe(true)
          expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
          expect(yield* stored.get(input.providerID)).toEqual(original)
          expect(setup.calls.filter((call) => call.stage !== "usercode")).toHaveLength(0)
        }).pipe(Effect.provide(services(setup.hooks)))
      }),
    30000,
  )
}

it.instance(
  "Codex disposed plugin cannot issue a new headless request",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.promise(async () => setup.hooks.dispose?.())
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        expect(Exit.isFailure(yield* auth.authorize(input).pipe(Effect.exit))).toBe(true)
        expect(setup.calls).toHaveLength(0)
      }).pipe(Effect.provide(services(setup.hooks)))
    }),
  30000,
)

for (const action of ["success", "dispose"] as const) {
  it.instance(
    `Codex direct callback without optional signal: ${action}`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ stage: "poll", phase: "body" })
        const method = setup.hooks.auth?.methods[1]
        if (method?.type !== "oauth") throw new Error("Missing headless method")
        const authorization = yield* Effect.promise(() => method.authorize())
        if (authorization.method !== "auto") throw new Error("Expected auto callback")
        const callback = authorization.callback().then(
          (value) => ({ ok: true, value }),
          () => ({ ok: false }),
        )
        yield* setup.ready
        if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
        if (action === "success") setup.release()
        const result = yield* Effect.promise(() => bounded(callback, "direct no-signal callback"))
        expect(result.ok).toBe(action === "success")
        expect(setup.calls.filter((call) => call.stage === "exchange")).toHaveLength(action === "success" ? 1 : 0)
      }),
    30000,
  )
}

for (const action of ["interrupt", "dispose"] as const) {
  it.instance(
    `Codex ${action} old callback leaves replacement ${action === "dispose" ? "plugin" : "attempt"} usable`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ stage: "poll", phase: "headers", ignoreAbort: true })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const stored = yield* Auth.Service
          yield* stored.set(input.providerID, original)
          yield* auth.authorize(input)
          const old = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          yield* setup.ready
          if (action === "interrupt") yield* Fiber.interrupt(old)
          if (action === "dispose") yield* Effect.promise(async () => setup.hooks.dispose?.())
          if (action === "interrupt") {
            yield* auth.authorize(input)
            yield* auth.callback(input)
          }
          if (action === "dispose") {
            const replacement = yield* Effect.promise(setup.create)
            yield* Effect.gen(function* () {
              const next = yield* ProviderAuth.Service
              yield* next.authorize(input)
              // Repeat old disposal after the new instance has been created.
              yield* Effect.promise(async () => setup.hooks.dispose?.())
              yield* next.callback(input)
            }).pipe(Effect.provide(Layer.fresh(services(replacement))))
          }
          setup.release()
          yield* setup.settled()
          if (action === "dispose") expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true)
          expect(yield* stored.get(input.providerID)).toMatchObject({ type: "oauth", access: "access-2" })
          expect(setup.calls.filter((call) => call.stage === "exchange").map((call) => call.flow)).toEqual(["2"])
        }).pipe(Effect.provide(services(setup.hooks)))
      }),
    30000,
  )
}

it.instance(
  "ProviderAuth preserves zero-argument auto and exact manual code callbacks",
  () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
              const url = new URL(request.url)
              calls.push(url.pathname + url.search)
              return Response.json(
                url.searchParams.get("code") === "bad" ? { type: "failed" } : { type: "success", key: url.pathname },
              )
            },
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      const hooks: Hooks = {
        auth: {
          provider: "openai",
          methods: [
            {
              label: "External zero-argument auto",
              type: "oauth",
              async authorize() {
                return {
                  url: server.url.href,
                  instructions: "fixture",
                  method: "auto",
                  callback: async () => (await fetch(new URL("/auto", server.url))).json(),
                }
              },
            },
            {
              label: "External manual",
              type: "oauth",
              async authorize() {
                return {
                  url: server.url.href,
                  instructions: "fixture",
                  method: "code",
                  callback: async (code) => {
                    expect(typeof code).toBe("string")
                    return (await fetch(new URL(`/manual?${new URLSearchParams({ code })}`, server.url))).json()
                  },
                }
              },
            },
          ],
        },
      }
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const stored = yield* Auth.Service
        yield* auth.authorize({ ...input, method: 0 })
        yield* auth.callback({ ...input, method: 0 })
        expect(yield* stored.get(input.providerID)).toMatchObject({ type: "api", key: "/auto" })
        yield* auth.authorize({ ...input, method: 1 })
        expect(Exit.isFailure(yield* auth.callback({ ...input, method: 1 }).pipe(Effect.exit))).toBe(true)
        expect(Exit.isFailure(yield* auth.callback({ ...input, method: 1, code: "bad" }).pipe(Effect.exit))).toBe(true)
        yield* auth.callback({ ...input, method: 1, code: "good code" })
        expect(yield* stored.get(input.providerID)).toMatchObject({ type: "api", key: "/manual" })
        expect(calls).toEqual(["/auto", "/manual?code=bad", "/manual?code=good+code"])
      }).pipe(Effect.provide(services(hooks)))
    }),
  30000,
)
