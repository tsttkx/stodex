import { describe, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Logger, Option, Ref, Tracer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Flag } from "@stodex-ai/core/flag/flag"
import { Global } from "@stodex-ai/core/global"
import { EventV2 } from "@stodex-ai/core/event"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import { it } from "./lib/effect"
import { readFile, rm, rmdir, writeFile, utimes, mkdir } from "fs/promises"
import { writeFileSync } from "fs"
import path from "path"

// test/preload.ts pins STODEX_MODELS_PATH to a fixture so other tests can
// resolve providers without network. These tests need to drive the on-disk
// cache themselves and silence the eager refresh fork. Save/restore around
// the suite — never leak the mutation to subsequent test files in the same
// bun process.
const ORIGINAL_MODELS_PATH = Flag.STODEX_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.STODEX_DISABLE_MODELS_FETCH
beforeAll(() => {
  Flag.STODEX_MODELS_PATH = undefined
  Flag.STODEX_DISABLE_MODELS_FETCH = true
})
afterAll(() => {
  Flag.STODEX_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.STODEX_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
})

const cacheFile = path.join(Global.Path.cache, "models.json")

const fixture: Record<string, ModelsDev.Provider> = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_API_KEY"],
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        limit: { context: 128000, output: 8192 },
      },
    },
  },
}

const fixture2: Record<string, ModelsDev.Provider> = {
  beta: {
    id: "beta",
    name: "Beta",
    env: ["BETA_API_KEY"],
    models: {
      "beta-1": {
        id: "beta-1",
        name: "Beta One",
        release_date: "2026-02-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: false,
        limit: { context: 64000, output: 4096 },
      },
    },
  },
}

interface MockState {
  body: string
  status: number
  calls: Array<{ url: string; userAgent: string | null }>
  beforeResponse?: Effect.Effect<void>
}

const makeMockClient = (state: Ref.Ref<MockState>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(state, (s) => ({
        ...s,
        calls: [...s.calls, { url: request.url, userAgent: request.headers["user-agent"] ?? null }],
      }))
      const s = yield* Ref.get(state)
      if (s.beforeResponse) yield* s.beforeResponse
      return HttpClientResponse.fromWeb(request, new Response(s.body, { status: s.status }))
    }),
  )

const buildLayer = (state: Ref.Ref<MockState>) =>
  // Layer.fresh is required because the ModelsDev implementation is a module-level Layer constant,
  // and Effect.provide uses a process-global MemoMap by default — without fresh,
  // every test would reuse the cachedInvalidateWithTTL state from the first run.
  Layer.fresh(
    AppNodeBuilder.build(LayerNode.group([ModelsDev.node, EventV2.node]), [
      [LayerNodePlatform.httpClient, Layer.succeed(HttpClient.HttpClient, makeMockClient(state))],
    ]),
  )

const writeCacheText = (text: string, mtimeMs?: number) =>
  Effect.promise(async () => {
    await mkdir(Global.Path.cache, { recursive: true })
    await writeFile(cacheFile, text)
    if (mtimeMs !== undefined) {
      const t = mtimeMs / 1000
      await utimes(cacheFile, t, t)
    }
  })

const writeCache = (data: object, mtimeMs?: number) => writeCacheText(JSON.stringify(data), mtimeMs)

const provided = <A, E>(state: Ref.Ref<MockState>, eff: Effect.Effect<A, E, ModelsDev.Service | EventV2.Service>) =>
  eff.pipe(Effect.provide(buildLayer(state)))

const withFetchEnabled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Flag.STODEX_DISABLE_MODELS_FETCH
      Flag.STODEX_DISABLE_MODELS_FETCH = false
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        Flag.STODEX_DISABLE_MODELS_FETCH = previous
      }),
  )

beforeEach(async () => {
  await rm(cacheFile, { force: true })
})

afterAll(async () => {
  await rm(cacheFile, { force: true })
})

const initialState: MockState = {
  body: JSON.stringify(fixture),
  status: 200,
  calls: [],
}

describe("ModelsDev Service", () => {
  for (const kind of ["valid", "missing", "malformed", "unreadable"] as const) {
    it.live(`the ${kind} disk cache preserves fallback diagnostics without probing a successful read`, () =>
      Effect.gen(function* () {
        if (kind === "valid") yield* writeCache(fixture)
        if (kind === "malformed") yield* writeCacheText("{")
        if (kind === "unreadable") {
          // A directory exists but cannot be read as the catalog file.
          yield* Effect.acquireRelease(
            Effect.promise(() => mkdir(cacheFile, { recursive: true })),
            () => Effect.promise(() => rmdir(cacheFile).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error
            })),
          )
        }
        const state = yield* Ref.make(initialState)
        const tracer = yield* Effect.tracer
        const checks: string[] = []
        const warnings: unknown[] = []
        const status = yield* provided(state, ModelsDev.Service.use((svc) => svc.status())).pipe(
          Effect.provide(Logger.layer([Logger.make(({ message, logLevel }) => {
            if (logLevel === "Warn" && Array.isArray(message) && message[0] === "Failed to load models.dev catalog") {
              warnings.push(message)
            }
          })])),
          Effect.withTracer(Tracer.make({ span(options) {
            const parent = Option.getOrUndefined(options.parent)
            if (options.name === "FileSystem.existsSafe" && parent?._tag === "Span" && parent.name.startsWith("ModelsDev.")) {
              checks.push(parent.name)
            }
            return tracer.span(options)
          } })),
          Effect.withTracerEnabled(true),
        )
        expect(status.source).toBe(kind === "valid" ? "cache" : "snapshot")
        expect((yield* Ref.get(state)).calls).toHaveLength(0)
        expect(checks.filter((name) => name === "ModelsDev.load")).toHaveLength(
          kind === "missing" || kind === "unreadable" ? 1 : 0,
        )
        if (kind === "valid") expect(checks).toEqual([])
        expect(warnings).toEqual(kind === "malformed" || kind === "unreadable"
          ? [["Failed to load models.dev catalog", { filename: cacheFile, cause: expect.anything() }]]
          : [])
      }),
    )
  }

  it.live("get() returns providers from disk when cache file exists", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixture)
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() starts offline from the repository snapshot without fetching", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(Object.keys(result).length).toBeGreaterThan(0)
      expect(result.openai?.models).toBeDefined()
      expect(result.openai?.models["gpt-5.6-sol"]?.id).toBe("gpt-5.6-sol")
      expect(result.openai?.models["gpt-5.6-terra"]?.id).toBe("gpt-5.6-terra")
      expect(result.openai?.models["gpt-5.6-luna"]?.id).toBe("gpt-5.6-luna")
      expect(result.openai?.models["gpt-5.5"]?.id).toBe("gpt-5.5")
      expect(result.xai?.models["grok-4.6"]?.id).toBe("grok-4.6")
      expect(result.deepseek?.models["deepseek-v4-flash"]?.id).toBe("deepseek-v4-flash")
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() recovers from a corrupted cache file using the snapshot without fetching", () =>
    Effect.gen(function* () {
      yield* writeCacheText("{")
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const models = yield* ModelsDev.Service
          return { catalog: yield* models.get(), status: yield* models.status() }
        }),
      )
      expect(result.catalog.openai?.models).toBeDefined()
      expect(result.status.source).toBe("snapshot")
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8").catch(() => undefined))).toBeUndefined()
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() is single-flight under concurrent calls", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const results = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          return yield* Effect.all([svc.get(), svc.get(), svc.get(), svc.get(), svc.get()], {
            concurrency: "unbounded",
          })
        }),
      )
      for (const result of results) expect(result).toEqual(fixture)
    }),
  )

  it.live("get() caches across calls (later disk writes are ignored until invalidate)", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const first = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const a = yield* svc.get()
          // mutate disk between calls — cache should mask the change
          yield* writeCache(fixture2)
          const b = yield* svc.get()
          return { a, b }
        }),
      )
      expect(first.a).toEqual(fixture)
      expect(first.b).toEqual(fixture)
    }),
  )

  it.live("refresh(true) fetches via HttpClient and updates the cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            const before = yield* svc.get()
            const refresh = yield* svc.refresh(true)
            const after = yield* svc.get()
            return { before, refresh, after }
          }),
        ),
      )
      expect(result.before).toEqual(fixture)
      expect(result.refresh.status).toBe("updated")
      expect(result.after).toEqual(fixture2)
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(final.calls[0].url).toContain("/api.json")
      expect(final.calls[0].userAgent).toContain("/cli")
    }),
  )

  it.live("refresh(false) skips fetch when on-disk file is fresh", () =>
    Effect.gen(function* () {
      // Fresh: mtime within the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(state, withFetchEnabled(ModelsDev.Service.use((s) => s.refresh(false))))
      expect(result.status).toBe("not_modified")
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("refresh(false) fetches when on-disk file is stale", () =>
    Effect.gen(function* () {
      // Stale: mtime 10 minutes ago, beyond the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            const refresh = yield* svc.refresh(false)
            return { refresh, catalog: yield* svc.get() }
          }),
        ),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(result.refresh.status).toBe("updated")
      expect(result.catalog).toEqual(fixture2)
    }),
  )

  it.live("refresh reports HTTP errors and leaves cache intact", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, status: 500, body: "boom" })
      const result = yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            const refresh = yield* svc.refresh(true)
            return { refresh, catalog: yield* svc.get() }
          }),
        ),
      )
      expect(result.refresh.status).toBe("fetch_failed")
      expect(result.catalog).toEqual(fixture)
      // retryTransient retries 5xx, so calls may be > 1.
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBeGreaterThanOrEqual(1)
    }),
  )

  for (const source of ["cache", "snapshot"] as const) {
    it.live(`unchanged refresh renews the cache lifetime after loading ${source}`, () =>
      Effect.gen(function* () {
        if (source === "cache") yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
        const state = yield* Ref.make(initialState)
        const result = yield* provided(
          state,
          withFetchEnabled(
            Effect.gen(function* () {
              const svc = yield* ModelsDev.Service
              const catalog = yield* svc.get()
              yield* Ref.update(state, (value) => ({ ...value, body: JSON.stringify(catalog) }))
              const first = yield* svc.refresh(false)
              const second = yield* svc.refresh(false)
              return { catalog, first, second, after: yield* svc.get() }
            }),
          ),
        )
        expect(result.first.status).toBe("not_modified")
        expect(result.second.status).toBe("not_modified")
        expect((yield* Ref.get(state)).calls).toHaveLength(1)
        expect(result.after).toEqual(result.catalog)
        expect(JSON.parse(yield* Effect.promise(() => readFile(cacheFile, "utf8")))).toEqual(result.catalog)
      }),
    )
  }

  it.live("successful unchanged refresh clears the previous refresh error", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: "{" })
      yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            expect((yield* svc.refresh(true)).status).toBe("validation_failed")
            expect((yield* svc.status()).error).toBeDefined()
            yield* Ref.update(state, (value) => ({ ...value, body: JSON.stringify(fixture) }))
            expect((yield* svc.refresh(true)).status).toBe("not_modified")
            expect((yield* svc.status()).error).toBeUndefined()
          }),
        ),
      )
    }),
  )

  it.live("queued forced refresh compares against the catalog active after acquiring the lock", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const state = yield* Ref.make<MockState>({
        ...initialState,
        body: JSON.stringify(fixture2),
        beforeResponse: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })
      yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            yield* svc.get()
            const first = yield* svc.refresh(true).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Deferred.await(started)
            yield* Ref.update(state, (value) => ({
              ...value,
              body: JSON.stringify(fixture),
              beforeResponse: undefined,
            }))
            const second = yield* svc.refresh(true).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Deferred.succeed(release, undefined)
            expect((yield* Fiber.join(first)).status).toBe("updated")
            expect((yield* Fiber.join(second)).status).toBe("updated")
            expect(yield* svc.get()).toEqual(fixture)
          }),
        ),
      )
      expect((yield* Ref.get(state)).calls).toHaveLength(2)
    }),
  )

  it.live("refresh rejects invalid JSON and preserves the current cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: "{" })
      const result = yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            const refresh = yield* svc.refresh(true)
            return { refresh, catalog: yield* svc.get() }
          }),
        ),
      )
      expect(result.refresh.status).toBe("validation_failed")
      expect(result.catalog).toEqual(fixture)
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(fixture))
    }),
  )

  it.live("refresh rejects invalid nested model fields and preserves extension metadata", () =>
    Effect.gen(function* () {
      const valid = {
        acme: {
          ...fixture.acme!,
          extension: { preserved: true },
          models: { "acme-1": { ...fixture.acme!.models["acme-1"], extension: "keep" } },
        },
      }
      yield* writeCache(valid)
      const state = yield* Ref.make({
        ...initialState,
        body: JSON.stringify({
          acme: {
            ...fixture.acme,
            models: { "acme-1": { ...fixture.acme!.models["acme-1"], limit: { context: "invalid", output: 8192 } } },
          },
        }),
      })
      const result = yield* provided(
        state,
        withFetchEnabled(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            return { refresh: yield* svc.refresh(true), catalog: yield* svc.get() }
          }),
        ),
      )
      expect(result.refresh.status).toBe("validation_failed")
      expect(result.catalog).toEqual(valid)
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(valid))
    }),
  )

  it.live("refresh adopts a fresh cache written by another process", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const before = yield* svc.status()
          yield* writeCache(fixture)
          const refresh = yield* withFetchEnabled(svc.refresh(false))
          return { before, refresh, catalog: yield* svc.get() }
        }),
      )
      expect(result.before.source).toBe("snapshot")
      expect(result.refresh).toMatchObject({ status: "updated", source: "cache" })
      expect(result.catalog).toEqual(fixture)
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  it.live("unchanged cache checks do not accept a later malformed or schema-invalid replacement", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: "null" })
      yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          expect(yield* svc.get()).toEqual(fixture)
          expect((yield* withFetchEnabled(svc.refresh(false))).status).toBe("not_modified")
          for (const text of ["{", JSON.stringify({ acme: { ...fixture.acme, env: 42 } })]) {
            yield* writeCacheText(text)
            expect((yield* withFetchEnabled(svc.refresh(false))).status).toBe("validation_failed")
            expect(yield* svc.get()).toEqual(fixture)
          }
        }),
      )
      expect((yield* Ref.get(state)).calls).toHaveLength(2)
    }),
  )

  it.live("fresh checks reuse only validated active cache bytes; changed files and forced responses are validated", () =>
    Effect.gen(function* () {
      const original = JSON.stringify(fixture)
      const changed = original.replace('"Acme"', '"AcMa"')
      expect(changed.length).toBe(original.length)
      expect(changed).not.toBe(original)
      const timestamp = Date.now()
      yield* writeCacheText(original, timestamp)
      const state = yield* Ref.make(initialState)
      const observed = { validations: 0, refreshEvents: 0 }
      const tracer = yield* Effect.tracer
      yield* provided(state, Effect.gen(function* () {
        const svc = yield* ModelsDev.Service
        const bus = yield* EventV2.Service
        const unsubscribe = yield* bus.listen((event) => Effect.sync(() => {
          if (event.type === ModelsDev.Event.Refreshed.type) observed.refreshEvents++
        }))
        yield* Effect.addFinalizer(() => unsubscribe)
        expect(yield* svc.get()).toEqual(fixture)
        expect(observed.validations).toBe(1)
        const refresh = (force = false) => withFetchEnabled(svc.refresh(force))
        expect((yield* refresh()).status).toBe("not_modified")
        expect(observed.validations).toBe(1)

        // UTF-8 decoding strips the BOM. Equality must be checked on the actual file bytes.
        yield* writeCacheText("\uFEFF" + original, timestamp)
        expect((yield* refresh()).status).toBe("not_modified")
        expect(observed.validations).toBe(2)
        // A different serialization can still have the same public catalog hash.
        yield* writeCacheText(original + "\n", timestamp)
        expect((yield* refresh()).status).toBe("not_modified")
        expect(observed).toEqual({ validations: 3, refreshEvents: 0 })
        yield* writeCacheText(changed, timestamp)
        expect(yield* refresh()).toMatchObject({ status: "updated", source: "cache" })
        expect((yield* svc.get()).acme?.name).toBe("AcMa")
        expect(observed.refreshEvents).toBe(1)
        const adopted = observed.validations
        expect(adopted).toBe(4)
        expect((yield* refresh()).status).toBe("not_modified")
        expect(observed).toEqual({ validations: adopted, refreshEvents: 1 })

        expect(yield* refresh(true)).toMatchObject({ status: "updated", source: "network" })
        const fetched = observed.validations
        expect(fetched).toBe(adopted + 1)
        expect(yield* svc.get()).toEqual(fixture)
        expect((yield* refresh(true)).status).toBe("not_modified")
        expect(observed).toEqual({ validations: fetched + 1, refreshEvents: 2 })
        expect((yield* refresh()).status).toBe("not_modified")
        expect(observed).toEqual({ validations: fetched + 1, refreshEvents: 2 })
        expect((yield* Ref.get(state)).calls).toHaveLength(2)
      }).pipe(Effect.scoped)).pipe(
        Effect.withTracer(Tracer.make({ span(options) {
          if (options.name === "ModelsDev.validate") observed.validations++
          return tracer.span(options)
        } })),
        Effect.withTracerEnabled(true),
      )
    }),
  )

  for (const source of ["cache", "network"] as const) {
    it.live(`catalog replaced during ${source} adoption uses the final disk contents and hash`, () =>
      Effect.gen(function* () {
        yield* writeCache(fixture)
        const replacement = { beta: { ...fixture2.beta!, name: "Replaced on disk" } }
        const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
        const tracer = yield* Effect.tracer
        let populates = 0
        yield* provided(state, Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          expect(yield* svc.get()).toEqual(fixture)
          if (source === "cache") yield* writeCache(fixture2)
          const refreshed = yield* withFetchEnabled(svc.refresh(source === "network"))
          expect(yield* svc.get()).toEqual(replacement)
          expect(refreshed).toEqual({ status: "updated", source, hash: (yield* svc.status()).hash })
        })).pipe(
          Effect.withTracer(Tracer.make({ span(options) {
            if (options.name === "ModelsDev.populate" && ++populates === 2) {
              writeFileSync(cacheFile, JSON.stringify(replacement))
            }
            return tracer.span(options)
          } })),
          Effect.withTracerEnabled(true),
        )
        expect(populates).toBe(2)
      }),
    )
  }

  it.live("content validation observes changed catalogs even when their cache timestamp is unchanged", () =>
    Effect.gen(function* () {
      const timestamp = Date.now()
      yield* writeCache(fixture, timestamp)
      const state = yield* Ref.make({ ...initialState, body: "null" })
      yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          expect(yield* svc.get()).toEqual(fixture)
          yield* writeCache(fixture2, timestamp)
          expect((yield* withFetchEnabled(svc.refresh(false))).status).toBe("updated")
          expect(yield* svc.get()).toEqual(fixture2)
          yield* writeCache({ beta: { ...fixture2.beta, env: 42 } }, timestamp)
          expect((yield* withFetchEnabled(svc.refresh(false))).status).toBe("validation_failed")
          expect(yield* svc.get()).toEqual(fixture2)
        }),
      )
      expect((yield* Ref.get(state)).calls).toHaveLength(1)
    }),
  )

  for (const source of ["network", "cache"] as const) {
    it.live(`validation fingerprints do not confuse null with an overflowing number from ${source}`, () =>
      Effect.gen(function* () {
        const catalog = {
          acme: {
            ...fixture.acme,
            models: {
              "acme-1": {
                ...fixture.acme.models["acme-1"],
                reasoning_options: [{ type: "effort" as const, values: [null, "high"] }],
              },
            },
          },
        }
        const valid = JSON.stringify(catalog)
        const invalid = valid.replace('[null,"high"]', '[1e999,"high"]')
        // Both parse-and-stringify fingerprints collide; original bytes do not.
        expect(JSON.stringify(JSON.parse(invalid))).toBe(valid)
        yield* writeCacheText(valid)
        const state = yield* Ref.make({ ...initialState, body: invalid })
        yield* provided(
          state,
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            expect(yield* svc.get()).toEqual(catalog)
            if (source === "cache") yield* writeCacheText(invalid)
            expect((yield* withFetchEnabled(svc.refresh(source === "network"))).status).toBe("validation_failed")
            expect(yield* svc.get()).toEqual(catalog)
          }),
        )
      }),
    )
  }

  it.live("refresh rejects identity mismatches and preserves the current cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({
        ...initialState,
        body: JSON.stringify({ acme: { ...fixture.acme, id: "different" } }),
      })
      const result = yield* provided(state, withFetchEnabled(ModelsDev.Service.use((s) => s.refresh(true))))
      expect(result.status).toBe("validation_failed")
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(fixture))
    }),
  )

  it.live("refresh is disabled by STODEX_DISABLE_MODELS_FETCH", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.refresh(true)),
      )
      expect(result.status).toBe("fetch_disabled")
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )
})
