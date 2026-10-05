import { describe, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Ref } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { it } from "./lib/effect"
import { readFile, rm, writeFile, utimes, mkdir } from "fs/promises"
import path from "path"

// test/preload.ts pins OPENCODE_MODELS_PATH to a fixture so other tests can
// resolve providers without network. These tests need to drive the on-disk
// cache themselves and silence the eager refresh fork. Save/restore around
// the suite — never leak the mutation to subsequent test files in the same
// bun process.
const ORIGINAL_MODELS_PATH = Flag.OPENCODE_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.OPENCODE_DISABLE_MODELS_FETCH
beforeAll(() => {
  Flag.OPENCODE_MODELS_PATH = undefined
  Flag.OPENCODE_DISABLE_MODELS_FETCH = true
})
afterAll(() => {
  Flag.OPENCODE_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.OPENCODE_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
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
    AppNodeBuilder.build(ModelsDev.node, [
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

const provided = <A, E>(state: Ref.Ref<MockState>, eff: Effect.Effect<A, E, ModelsDev.Service>) =>
  eff.pipe(Effect.provide(buildLayer(state)))

const withFetchEnabled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Flag.OPENCODE_DISABLE_MODELS_FETCH
      Flag.OPENCODE_DISABLE_MODELS_FETCH = false
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        Flag.OPENCODE_DISABLE_MODELS_FETCH = previous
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
      const result = yield* provided(
        state,
        withFetchEnabled(ModelsDev.Service.use((s) => s.refresh(false))),
      )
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

  it.live("refresh rejects identity mismatches and preserves the current cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({
        ...initialState,
        body: JSON.stringify({ acme: { ...fixture.acme, id: "different" } }),
      })
      const result = yield* provided(
        state,
        withFetchEnabled(ModelsDev.Service.use((s) => s.refresh(true))),
      )
      expect(result.status).toBe("validation_failed")
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(fixture))
    }),
  )

  it.live("refresh is disabled by OPENCODE_DISABLE_MODELS_FETCH", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(state, ModelsDev.Service.use((s) => s.refresh(true)))
      expect(result.status).toBe("fetch_disabled")
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )
})
