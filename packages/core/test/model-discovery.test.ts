import { describe, expect, test } from "bun:test"
import path from "path"
import { readdir } from "node:fs/promises"
import { Effect, Fiber, Scope, Stream } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { makeGlobalNode } from "../src/effect/app-node"
import { httpClient } from "../src/effect/app-node-platform"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { ModelDiscovery } from "../src/model-discovery"
import { tmpdir } from "./fixture/tmpdir"

async function fixture(fetch: (request: Request) => Response | Promise<Response>) {
  const directory = await tmpdir()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })
  return {
    directory: directory.path,
    input: {
      baseUrl: server.url.origin,
      apiKey: "local-test-key",
      apiFormat: "openai_responses" as const,
      model: "third-party-alias",
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      await directory[Symbol.asyncDispose]()
    },
  }
}

function run<A, E>(
  directory: string,
  program: Effect.Effect<A, E, ModelDiscovery.Service | Scope.Scope>,
  options?: Parameters<typeof ModelDiscovery.layerWith>[0],
) {
  return program.pipe(
    Effect.scoped,
    Effect.provide(
      AppNodeBuilder.build(
        makeGlobalNode({
          service: ModelDiscovery.Service,
          layer: ModelDiscovery.layerWith(options),
          deps: [FSUtil.node, Global.node, httpClient],
        }),
        [[Global.node, Global.layerWith({ cache: directory })]],
      ),
    ),
    Effect.runPromise,
  )
}

describe("model discovery", () => {
  test("lookup returns immediately while one background request refreshes all configured IDs", async () => {
    const gate = Promise.withResolvers<void>()
    const requests: Request[] = []
    await using local = await fixture(async (request) => {
      requests.push(request)
      await gate.promise
      return Response.json({ data: [{ id: "third-party-alias" }, { id: "another" }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        const changed = yield* discovery.changes.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
        const lookups = yield* Effect.all(
          Array.from({ length: 12 }, (_, i) =>
            discovery.lookup({ ...local.input, model: i % 2 ? "third-party-alias" : "another" }),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.timeout(500))
        expect(lookups.every((model) => model === undefined)).toBe(true)
        gate.resolve()
        yield* discovery.refresh(local.input)
        expect(requests).toHaveLength(1)
        expect(yield* discovery.lookup(local.input)).toMatchObject({ id: "third-party-alias" })
        expect(yield* discovery.lookup({ ...local.input, model: "THIRD-PARTY-ALIAS" })).toBeUndefined()
        expect(yield* Fiber.join(changed).pipe(Effect.timeout(500))).toEqual([ModelDiscovery.key(local.input)])
      }),
    )
  })

  test("coalesces explicit refreshes and isolates credentials and API protocols", async () => {
    const received: { authorization: string | null; key: string | null; version: string | null }[] = []
    await using local = await fixture(async (request) => {
      received.push({
        authorization: request.headers.get("authorization"),
        key: request.headers.get("x-api-key"),
        version: request.headers.get("anthropic-version"),
      })
      await Bun.sleep(20)
      return Response.json({ data: [{ id: request.headers.get("x-api-key") ?? request.headers.get("authorization") }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* Effect.all(
          Array.from({ length: 10 }, () => discovery.refresh(local.input)),
          { concurrency: "unbounded" },
        )
        expect(received).toHaveLength(1)
        yield* discovery.refresh({ ...local.input, apiKey: "second-key" })
        yield* discovery.refresh({ ...local.input, apiFormat: "openai_chat" })
        yield* discovery.refresh({ ...local.input, apiFormat: "anthropic_messages" })
        expect(received).toHaveLength(4)
        expect(received[3]).toEqual({ authorization: null, key: "local-test-key", version: "2023-06-01" })
        expect(yield* discovery.lookup({ ...local.input, model: "Bearer second-key" })).toBeUndefined()
        expect(
          yield* discovery.lookup({ ...local.input, apiKey: "second-key", model: "Bearer second-key" }),
        ).toBeDefined()
      }),
    )
  })

  test("parses explicit metadata and aliases without inferring capabilities from provider or name", async () => {
    await using local = await fixture(() =>
      Response.json({
        data: [
          { id: "deepseek-unknown" },
          {
            id: "canonical-model",
            aliases: ["third-party-alias"],
            display_name: "Original display",
            context_window: 128000,
            max_output_tokens: 32000,
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
            supports_tool_calls: true,
            supports_reasoning: true,
            effort: { supported_levels: ["low", "high", "high"], default_level: "high", toggle: false },
            secret: "must-not-persist",
            arbitrary: { apiKey: "must-not-persist" },
          },
          {
            id: "renamed",
            original_model: "original",
            effort: { supported_levels: ["low"], default_level: "invalid" },
          },
          { id: "disabled", supports_tool_calls: false, supports_reasoning: false },
        ],
      }),
    )
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup(local.input)).toMatchObject({
          id: "third-party-alias",
          canonicalID: "canonical-model",
          name: "Original display",
          context: 128000,
          output: 32000,
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
          tools: true,
          reasoning: true,
          effort: { levels: ["low", "high"], default: "high", toggle: false },
        })
        const unknown = yield* discovery.lookup({ ...local.input, model: "deepseek-unknown" })
        expect(unknown?.tools).toBeUndefined()
        expect(unknown?.reasoning).toBeUndefined()
        expect(unknown?.effort).toBeUndefined()
        expect(yield* discovery.lookup({ ...local.input, model: "disabled" })).toMatchObject({
          tools: false,
          reasoning: false,
        })
        expect(yield* discovery.lookup({ ...local.input, model: "renamed" })).toMatchObject({
          canonicalID: "original",
          effort: { levels: ["low"], default: undefined },
        })
      }),
    )
    const saved = await Bun.file(
      path.join(local.directory, "model-discovery", `${ModelDiscovery.key(local.input)}.json`),
    ).text()
    expect(saved).not.toContain("must-not-persist")
    expect(saved).not.toContain(local.input.apiKey)
    expect(saved).not.toContain(local.input.baseUrl)
  })

  test("collects next links and numbered pages before publishing a complete snapshot", async () => {
    const paths: string[] = []
    await using local = await fixture((request) => {
      const url = new URL(request.url)
      paths.push(url.pathname + url.search)
      if (!url.search) return Response.json({ data: [{ id: "first" }], next: "?page=2" })
      if (url.searchParams.get("page") === "2") return Response.json({ data: [{ id: "second" }], next_page: 3 })
      return Response.json({ data: [{ id: "third-party-alias" }], next: null })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup({ ...local.input, model: "first" })).toBeDefined()
        expect(yield* discovery.lookup({ ...local.input, model: "second" })).toBeDefined()
        expect(yield* discovery.lookup(local.input)).toBeDefined()
      }),
    )
    expect(paths).toEqual(["/v1/models", "/v1/models?page=2", "/v1/models?page=3"])
  })

  test("nullable metadata stays unknown without discarding valid IDs or neighboring models", async () => {
    await using local = await fixture(() =>
      Response.json({
        data: [
          {
            id: "third-party-alias",
            name: null,
            display_name: null,
            canonical_id: null,
            original_model: null,
            aliases: null,
            context_window: null,
            context_length: null,
            max_input_tokens: null,
            max_output_tokens: null,
            input_modalities: null,
            output_modalities: null,
            supports_tool_calls: null,
            supports_reasoning: null,
            capabilities: { tools: null, reasoning: null },
            architecture: null,
            top_provider: { max_completion_tokens: null },
            effort: { supported_levels: null, default_level: null },
          },
          { id: "known", supports_tool_calls: false, max_output_tokens: 8192 },
        ],
      }),
    )
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        const model = yield* discovery.lookup(local.input)
        expect(model?.id).toBe("third-party-alias")
        expect(model?.reasoning).toBeUndefined()
        expect(model?.tools).toBeUndefined()
        expect(model?.effort).toBeUndefined()
        expect(yield* discovery.lookup({ ...local.input, model: "known" })).toMatchObject({
          tools: false,
          output: 8192,
        })
      }),
    )
    const snapshot = await Bun.file(
      path.join(local.directory, "model-discovery", `${ModelDiscovery.key(local.input)}.json`),
    ).json()
    expect(snapshot.models).toEqual([{ id: "known", output: 8192, tools: false }, { id: "third-party-alias" }])
  })

  test("uses Anthropic after_id pagination and preserves configured API paths", async () => {
    const paths: string[] = []
    await using local = await fixture((request) => {
      const url = new URL(request.url)
      paths.push(url.pathname + url.search)
      return Response.json(
        url.search
          ? { data: [{ id: "third-party-alias" }], has_more: false }
          : { data: [{ id: "first" }], has_more: true, last_id: "first" },
      )
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        const input = {
          ...local.input,
          baseUrl: local.input.baseUrl + "/anthropic/",
          apiFormat: "anthropic_messages" as const,
        }
        yield* discovery.refresh(input)
        expect(yield* discovery.lookup(input)).toBeDefined()
      }),
    )
    expect(paths).toEqual(["/anthropic/v1/models", "/anthropic/v1/models?after_id=first"])
  })

  test("does not duplicate v1 and falls back only from a root endpoint on 404", async () => {
    const paths: string[] = []
    await using local = await fixture((request) => {
      paths.push(new URL(request.url).pathname)
      if (new URL(request.url).pathname === "/v1/models") return new Response("", { status: 404 })
      return Response.json({ data: [{ id: "third-party-alias" }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup(local.input)).toBeDefined()
        yield* discovery.refresh({ ...local.input, baseUrl: local.input.baseUrl + "/proxy/v1/" })
        yield* discovery.refresh({
          ...local.input,
          baseUrl: local.input.baseUrl + "/anthropic/v1",
          apiFormat: "anthropic_messages",
        })
      }),
    )
    expect(paths).toEqual(["/v1/models", "/models", "/proxy/v1/models", "/anthropic/v1/models"])
    expect(ModelDiscovery.key(local.input)).toBe(
      ModelDiscovery.key({ ...local.input, baseUrl: local.input.baseUrl + "/v1/" }),
    )
  })

  test("retains last good metadata after HTTP, malformed, looping and incomplete pagination failures", async () => {
    const mode = { value: "good" }
    await using local = await fixture(() => {
      if (mode.value === "http") return new Response("", { status: 503 })
      if (mode.value === "malformed") return Response.json({ data: [{ name: "missing id" }] })
      if (mode.value === "loop") return Response.json({ data: [{ id: "partial" }], next: "/v1/models" })
      if (mode.value === "incomplete") return Response.json({ data: [{ id: "partial" }], has_more: true })
      return Response.json({ data: [{ id: "third-party-alias", context_window: 12345 }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        for (const value of ["http", "malformed", "loop", "incomplete"]) {
          mode.value = value
          yield* discovery.refresh(local.input)
          expect(yield* discovery.lookup(local.input)).toMatchObject({ context: 12345 })
          expect(yield* discovery.lookup({ ...local.input, model: "partial" })).toBeUndefined()
        }
      }),
    )
  })

  test("never sends credentials to cross-origin pagination or redirects", async () => {
    const leaked: Request[] = []
    await using other = await fixture((request) => {
      leaked.push(request)
      return Response.json({ data: [{ id: "third-party-alias" }] })
    })
    const mode = { value: "next" }
    await using local = await fixture(() =>
      mode.value === "next"
        ? Response.json({ data: [{ id: "partial" }], next: other.input.baseUrl + "/models" })
        : Response.redirect(other.input.baseUrl + "/models", 302),
    )
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup(local.input)).toBeUndefined()
        mode.value = "redirect"
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup(local.input)).toBeUndefined()
      }),
    )
    expect(leaked).toHaveLength(0)
  })

  test("restores persisted metadata in a new service and honors TTL without a request", async () => {
    const requests: Request[] = []
    await using local = await fixture((request) => {
      requests.push(request)
      return Response.json({ data: [{ id: "third-party-alias", supports_reasoning: true }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
      }),
    )
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        expect(yield* discovery.lookup(local.input)).toMatchObject({ id: "third-party-alias", reasoning: true })
        yield* Effect.sleep(20)
      }),
    )
    expect(requests).toHaveLength(1)
    expect(await readdir(path.join(local.directory, "model-discovery"))).toEqual([
      `${ModelDiscovery.key(local.input)}.json`,
    ])
  })

  test("corrupt disk cache and unavailable endpoints do not prevent model lookup", async () => {
    const requests: Request[] = []
    await using local = await fixture((request) => {
      requests.push(request)
      return new Response("", { status: 500 })
    })
    await Bun.write(
      path.join(local.directory, "model-discovery", `${ModelDiscovery.key(local.input)}.json`),
      "not-json",
    )
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        expect(yield* discovery.lookup(local.input)).toBeUndefined()
        yield* discovery.refresh(local.input)
        yield* Effect.all(
          Array.from({ length: 8 }, () => discovery.lookup(local.input)),
          { concurrency: "unbounded" },
        )
        yield* Effect.sleep(20)
        expect(requests).toHaveLength(1)
      }),
    )
  })

  test("page count limit rejects incomplete replacement snapshots", async () => {
    const mode = { value: "good" }
    const requests: Request[] = []
    await using local = await fixture(async (request) => {
      requests.push(request)
      if (mode.value === "pages")
        return Response.json({
          data: [{ id: "partial" }],
          next_page: Number(new URL(request.url).searchParams.get("page") ?? 1) + 1,
        })
      return Response.json({ data: [{ id: "third-party-alias" }] })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        mode.value = "pages"
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup({ ...local.input, model: "partial" })).toBeUndefined()
        expect(yield* discovery.lookup(local.input)).toBeDefined()
        expect(requests).toHaveLength(21)
      }),
      { timeout: 2000 },
    )
  })

  test("timeout aborts the actual HTTP request", async () => {
    const aborted = Promise.withResolvers<void>()
    const mode = { value: "good" }
    await using local = await fixture(async (request) => {
      if (mode.value === "good") return Response.json({ data: [{ id: "third-party-alias" }] })
      request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
      await aborted.promise
      return new Response("", { status: 499 })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        mode.value = "timeout"
        yield* discovery.refresh(local.input)
        yield* Effect.promise(() => aborted.promise).pipe(Effect.timeout(1000))
        expect(yield* discovery.lookup(local.input)).toBeDefined()
      }),
      { timeout: 60 },
    )
  })

  test("disposing the service aborts its background refresh", async () => {
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    await using local = await fixture(async (request) => {
      request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
      started.resolve()
      await aborted.promise
      return new Response("", { status: 499 })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.lookup(local.input)
        yield* Effect.promise(() => started.promise).pipe(Effect.timeout(1000))
      }),
    )
    await Effect.promise(() => aborted.promise).pipe(Effect.timeout(1000), Effect.runPromise)
  })

  test("expired cache returns stale metadata while refreshing and failures back off before retry", async () => {
    const gate = Promise.withResolvers<void>()
    const mode = { value: "first" }
    const received: Request[] = []
    await using local = await fixture(async (request) => {
      received.push(request)
      if (mode.value === "failure") return new Response("", { status: 503 })
      if (mode.value === "refresh") await gate.promise
      return Response.json({
        data: [{ id: "third-party-alias", context_window: mode.value === "first" ? 1000 : 2000 }],
      })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        mode.value = "refresh"
        yield* Effect.sleep(275)
        expect(yield* discovery.lookup(local.input).pipe(Effect.timeout(500))).toMatchObject({ context: 1000 })
        gate.resolve()
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup(local.input)).toMatchObject({ context: 2000 })
        mode.value = "failure"
        yield* discovery.refresh(local.input)
        const count = received.length
        yield* discovery.lookup(local.input)
        yield* Effect.sleep(10)
        expect(received).toHaveLength(count)
        yield* Effect.sleep(260)
        yield* discovery.lookup(local.input)
        yield* discovery.refresh(local.input)
        expect(received).toHaveLength(count + 1)
      }),
      { ttl: 250, backoff: 250 },
    )
  })

  test("rejects same-origin redirects and contradictory continuation flags", async () => {
    const mode = { value: "redirect" }
    const received: string[] = []
    await using local = await fixture((request) => {
      received.push(new URL(request.url).pathname)
      if (mode.value === "redirect") return Response.redirect(new URL("/unexpected", request.url).href, 302)
      if (mode.value === "contradiction")
        return Response.json({ data: [{ id: "partial" }], has_more: false, next: "/unexpected" })
      return Response.json({ data: [{ id: "partial" }], has_more: true, next: null })
    })
    await run(
      local.directory,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(local.input)
        mode.value = "contradiction"
        yield* discovery.refresh(local.input)
        mode.value = "incomplete"
        yield* discovery.refresh(local.input)
        expect(yield* discovery.lookup({ ...local.input, model: "partial" })).toBeUndefined()
      }),
    )
    expect(received).toEqual(["/v1/models", "/v1/models", "/v1/models"])
  })
})
