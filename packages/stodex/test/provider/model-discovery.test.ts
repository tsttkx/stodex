import { expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { ConfigModelAPI } from "@stodex-ai/core/config/model-api"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { ModelV2 } from "@stodex-ai/core/model"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Provider.node, ModelDiscovery.node])))

const knownAlias = testEffect(
  LayerNode.compile(LayerNode.group([Provider.node, ModelDiscovery.node]), [
    [
      ModelsDev.node,
      Layer.succeed(
        ModelsDev.Service,
        ModelsDev.Service.of({
          get: () =>
            Effect.succeed({
              deepseek: {
                id: "deepseek",
                name: "DeepSeek",
                env: [],
                models: {
                  "deepseek-flash": {
                    id: "deepseek-flash",
                    name: "DeepSeek V4.1 Flash",
                    release_date: "2026-10-17",
                    attachment: false,
                    reasoning: true,
                    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
                    tool_call: true,
                    modalities: { input: ["text"], output: ["text"] },
                    limit: { context: 1_048_576, output: 384_000 },
                  },
                },
              },
            }),
          refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test-catalog" }),
          status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test-catalog" }),
        }),
      ),
    ],
  ]),
)

function endpoint(input: Partial<ConfigModelAPI.Info>, models: Record<string, unknown>[], wait?: Promise<void>) {
  const state = {
    item: {
      providerName: "DiscoveryRelay",
      catalogProvider: "missing-provider",
      model: "vendor/model-alias",
      apiFormat: "openai_responses" as const,
      apiKey: "local-test-key",
      baseUrl: "",
      ...input,
    } satisfies ConfigModelAPI.Info,
    models,
    status: 200,
    requests: [] as { path: string; authorization: string | null; key: string | null }[],
    bodies: [] as Record<string, unknown>[],
  }
  return {
    state,
    init: (directory: string) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                state.requests.push({
                  path: new URL(request.url).pathname,
                  authorization: request.headers.get("authorization"),
                  key: request.headers.get("x-api-key"),
                })
                if (request.method === "POST") {
                  const body = (await request.json()) as Record<string, unknown>
                  state.bodies.push(body)
                  if (new URL(request.url).pathname.endsWith("/responses"))
                    return Response.json({
                      id: "resp-test",
                      object: "response",
                      created_at: 1,
                      model: body.model,
                      status: "completed",
                      output: [],
                      usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
                    })
                  if (new URL(request.url).pathname.endsWith("/messages"))
                    return Response.json({
                      id: "msg-test",
                      type: "message",
                      role: "assistant",
                      model: body.model,
                      content: [{ type: "text", text: "ok" }],
                      stop_reason: "end_turn",
                      stop_sequence: null,
                      usage: { input_tokens: 1, output_tokens: 1 },
                    })
                  return Response.json({
                    id: "chat-test",
                    object: "chat.completion",
                    created: 1,
                    model: body.model,
                    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                  })
                }
                if (wait) await wait
                return Response.json({ data: state.models }, { status: state.status })
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        state.item.baseUrl = `http://127.0.0.1:${server.port}/v1`
        yield* Effect.promise(() =>
          Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ models: [state.item] })),
        )
      }),
  }
}

for (const modelID of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"]) {
  const fixture = endpoint({ catalogProvider: "deepseek", apiFormat: "openai_chat", model: modelID }, [])
  knownAlias.instance(
    `legacy known DeepSeek context alias inherits 1M without renaming ${modelID}`,
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(ProviderV2.ID.make("discoveryrelay"), ModelV2.ID.make(modelID))
      expect(model.limit.context).toBe(1_048_576)
      expect(model.contextInfo).toEqual({ source: "catalog" })
      expect(model.api.id).toBe(modelID)
      expect(model.variants?.max).toMatchObject({ reasoningEffort: "max" })
      expect(model.thinking?.effortRouting).toBeUndefined()
      const language = yield* provider.getLanguage(model)
      yield* Effect.promise(() =>
        language.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "local alias regression" }] }],
          maxOutputTokens: 128,
          providerOptions: ProviderTransform.providerOptions(model, { ...model.options, ...model.variants?.max }),
        }),
      )
      expect(fixture.state.bodies[0]).toMatchObject({ model: modelID, reasoning_effort: "max" })
    }),
    fixture,
    15_000,
  )
}

for (const apiFormat of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
  const fixture = endpoint({ apiFormat, model: " vendor/model-alias " }, [
    {
      id: "vendor/model-alias",
      name: "Endpoint model",
      context_window: 180_000,
      max_output_tokens: 12_000,
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
      supports_tool_calls: false,
      effort: { supported_levels: ["low", "max"], default_level: "max" },
    },
  ])
  it.instance(
    `legacy ${apiFormat} discovery preserves configured ID and adapts declared effort`,
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.api.id).toBe("vendor/model-alias")
      expect(model.name).toBe("Endpoint model")
      expect(model.limit).toEqual({ context: 180_000, output: 12_000 })
      expect(model.contextInfo).toEqual({ source: "endpoint" })
      expect(model.capabilities.input.image).toBe(true)
      expect(model.capabilities.toolcall).toBe(false)
      expect(model.effortInfo).toEqual({ source: "endpoint", status: "known" })
      expect(Object.keys(model.variants ?? {})).toEqual(["low", "max"])
      expect(model.variants?.max).toEqual(
        apiFormat === "anthropic_messages" ? { effort: "max" } : { reasoningEffort: "max" },
      )
      expect(model.options).toMatchObject(
        apiFormat === "anthropic_messages" ? { effort: "max" } : { reasoningEffort: "max" },
      )
      const language = yield* provider.getLanguage(model)
      expect(language.modelId).toBe("vendor/model-alias")
      yield* Effect.promise(() =>
        language.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "local regression" }] }],
          maxOutputTokens: 128,
          providerOptions: ProviderTransform.providerOptions(model, model.options),
        }),
      )
      expect(fixture.state.bodies[0]).toMatchObject({
        model: "vendor/model-alias",
        ...(apiFormat === "openai_chat"
          ? { reasoning_effort: "max" }
          : apiFormat === "openai_responses"
            ? { reasoning: { effort: "max" } }
            : { output_config: { effort: "max" } }),
      })
      expect(fixture.state.requests[0].path).toBe("/v1/models")
      expect(fixture.state.requests[0][apiFormat === "anthropic_messages" ? "key" : "authorization"]).toBe(
        apiFormat === "anthropic_messages" ? "local-test-key" : "Bearer local-test-key",
      )
    }),
    fixture,
    15_000,
  )
}

for (const effort of [["high", "low"], []] as ConfigModelAPI.Info["effort"][]) {
  const fixture = endpoint({ effort, contextWindow: 90_000 }, [
    {
      id: "vendor/model-alias",
      context_window: 180_000,
      effort: { supported_levels: ["low", "max"], default_level: "max" },
    },
  ])
  it.instance(
    `legacy explicit ${effort?.length ? "effort ordering" : "disabled efforts"} overrides discovery`,
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.limit.context).toBe(90_000)
      expect(model.contextInfo).toEqual({ source: "config" })
      expect(Object.keys(model.variants ?? {})).toEqual([...(effort ?? [])])
      expect(model.effortInfo).toEqual({ source: "config", status: effort?.length ? "known" : "disabled" })
      if (effort?.length) expect(model.options.reasoningEffort).toBe(effort[0])
    }),
    fixture,
    15_000,
  )
}

for (const apiFormat of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
  for (const catalog of [false, true]) {
    const modelID = catalog ? "deepseek-v4.1-flash" : "Vendor/Alias-Flash"
    const fixture = endpoint(
      { apiFormat, model: modelID, catalogProvider: catalog ? "deepseek" : "missing-provider" },
      [{ id: modelID, effort: { supported_levels: ["low", "high", "max"], default_level: "low" } }],
    )
    const runner = catalog ? knownAlias : it
    runner.instance(
      `legacy ${apiFormat} capitalized effort defaults to high and max stays max with catalog=${catalog}`,
      Effect.gen(function* () {
        const discovery = yield* ModelDiscovery.Service
        yield* discovery.refresh(fixture.state.item)
        const provider = yield* Provider.Service
        const model = yield* provider.getModel(ProviderV2.ID.make("discoveryrelay"), ModelV2.ID.make(modelID))
        expect(Object.keys(model.variants ?? {})).toEqual(["low", "high", "max"])
        expect(model.thinking?.defaultLevel).toBe("high")
        expect(model.options).toMatchObject(
          apiFormat === "anthropic_messages" ? { effort: "high" } : { reasoningEffort: "high" },
        )
        const language = yield* provider.getLanguage(model)
        for (const selected of [undefined, "max"] as const) {
          yield* Effect.promise(() =>
            language.doGenerate({
              prompt: [{ role: "user", content: [{ type: "text", text: "explicit default regression" }] }],
              maxOutputTokens: 128,
              providerOptions: ProviderTransform.providerOptions(model, {
                ...model.options,
                ...(selected === undefined ? {} : model.variants?.[selected]),
              }),
            }),
          )
        }
        expect(fixture.state.bodies).toHaveLength(2)
        fixture.state.bodies.forEach((body, index) => {
          const effort = index === 0 ? "high" : "max"
          expect(body).toMatchObject({
            model: modelID,
            ...(apiFormat === "openai_chat"
              ? { reasoning_effort: effort }
              : apiFormat === "openai_responses"
                ? { reasoning: { effort } }
                : { output_config: { effort } }),
          })
        })
      }),
      {
        init: (directory) =>
          Effect.gen(function* () {
            yield* fixture.init(directory)
            yield* Effect.promise(() =>
              Bun.write(
                path.join(directory, "stodex.json"),
                JSON.stringify({
                  models: [{ ...fixture.state.item, effort: ["Low", "High", "Max"], defaultEffort: "High" }],
                }),
              ),
            )
          }),
      },
      15_000,
    )
  }
}

for (const contextWindow of [undefined, 90_000]) {
  const fixture = endpoint({ contextWindow }, [{ id: "vendor/model-alias", context_window: 180_000 }])
  it.instance(
    `legacy context provenance applies advanced limits with explicit contextWindow=${contextWindow}`,
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.limit.context).toBe(contextWindow ?? 96_000)
      expect(model.contextInfo).toEqual({ source: "config" })
      expect(model.api.id).toBe("vendor/model-alias")
    }),
    {
      init: (directory) =>
        Effect.gen(function* () {
          yield* fixture.init(directory)
          yield* Effect.promise(() =>
            Bun.write(
              path.join(directory, "stodex.json"),
              JSON.stringify({
                models: [fixture.state.item],
                provider: {
                  discoveryrelay: { models: { "vendor/model-alias": { limit: { context: 96_000, output: 4096 } } } },
                },
              }),
            ),
          )
        }),
    },
    15_000,
  )
}

{
  const fixture = endpoint({}, [{ id: "vendor/model-alias", supports_tool_calls: false }])
  it.instance(
    "legacy context provenance stays fallback when discovery lists no context limit",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.limit.context).toBe(65_536)
      expect(model.contextInfo).toEqual({ source: "fallback" })
      expect(model.capabilities.toolcall).toBe(false)
    }),
    fixture,
    15_000,
  )
}

{
  const fixture = endpoint({ effort: ["high"] }, [
    {
      id: "vendor/model-alias",
      effort: { supported_levels: ["low", "max"] },
    },
  ])
  it.instance(
    "legacy advanced overlays cannot reroute explicit API models or restore excluded efforts",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.api.id).toBe("vendor/model-alias")
      expect(model.requestModelId).toBeUndefined()
      expect(model.options.model).toBeUndefined()
      expect(model.thinking?.effortRouting).toBeUndefined()
      expect(Object.keys(model.variants ?? {})).toEqual(["high"])
      expect(model.variants?.high.model).toBeUndefined()
      const language = yield* provider.getLanguage(model)
      yield* Effect.promise(() =>
        language.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "local regression" }] }],
          providerOptions: ProviderTransform.providerOptions(model, { ...model.options, ...model.variants?.high }),
        }),
      )
      expect(fixture.state.bodies[0]).toMatchObject({ model: "vendor/model-alias", reasoning: { effort: "high" } })
    }),
    {
      init: (directory) =>
        Effect.gen(function* () {
          yield* fixture.init(directory)
          yield* Effect.promise(() =>
            Bun.write(
              path.join(directory, "stodex.json"),
              JSON.stringify({
                models: [fixture.state.item],
                provider: {
                  discoveryrelay: {
                    options: { model: "wrong-provider-model" },
                    models: {
                      "vendor/model-alias": {
                        id: "wrong-model-id",
                        options: { model: "wrong-option-model" },
                        variants: { high: { model: "wrong-variant-model" }, max: { model: "wrong-max-model" } },
                      },
                    },
                  },
                },
              }),
            ),
          )
        }),
    },
    15_000,
  )
}

{
  const fixture = endpoint({ autoCompactTokens: 100_000 }, [{ id: "vendor/model-alias", context_window: 180_000 }])
  it.instance(
    "legacy compaction validation uses the discovered context before fallback budgets",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.limit.context).toBe(180_000)
      expect(model.autoCompactTokens).toBe(100_000)
    }),
    fixture,
    15_000,
  )
}

{
  const fixture = endpoint({ catalogProvider: "anthropic", apiFormat: "anthropic_messages" }, [
    {
      id: "vendor/model-alias",
      canonical_id: "claude-sonnet-4-6",
      effort: { supported_levels: ["high"], default_level: "high" },
    },
  ])
  it.instance(
    "legacy endpoint effort lists preserve catalog Anthropic thinking options",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.variants?.high).toMatchObject({ thinking: { type: "adaptive" }, effort: "high" })
      const language = yield* provider.getLanguage(model)
      yield* Effect.promise(() =>
        language.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "local regression" }] }],
          maxOutputTokens: 128,
          providerOptions: ProviderTransform.providerOptions(model, model.options),
        }),
      )
      expect(fixture.state.bodies[0]).toMatchObject({
        model: "vendor/model-alias",
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      })
    }),
    fixture,
    15_000,
  )
}

{
  const fixture = endpoint({ catalogProvider: "openai" }, [{ id: "vendor/model-alias", canonical_id: "gpt-5.5" }])
  it.instance(
    "legacy explicit canonical catalog match enriches metadata without replacing the alias",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(model.api.id).toBe("vendor/model-alias")
      expect(model.limit.context).toBeGreaterThan(65_536)
      expect(model.contextInfo).toEqual({ source: "catalog" })
      expect(model.cost.input).toBeGreaterThan(0)
      expect(model.effortInfo).toMatchObject({ source: "catalog", status: "known" })
      expect((yield* provider.getLanguage(model)).modelId).toBe("vendor/model-alias")
    }),
    fixture,
    15_000,
  )
}

{
  const pending = Promise.withResolvers<void>()
  const fixture = endpoint(
    {},
    [{ id: "vendor/model-alias", context_window: 140_000, effort: { supported_levels: ["high"] } }],
    pending.promise,
  )
  it.instance(
    "legacy model registration does not await discovery and refresh retains prior model snapshots",
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const first = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(first.limit.context).toBe(65_536)
      expect(first.contextInfo).toEqual({ source: "fallback" })
      expect(first.effortInfo?.status).toBe("unknown")
      pending.resolve()
      const updated = yield* pollWithTimeout(
        provider
          .getModel(ProviderV2.ID.make("discoveryrelay"), ModelV2.ID.make("vendor/model-alias"))
          .pipe(Effect.map((model) => (model.effortInfo?.source === "endpoint" ? model : undefined))),
        "discovery should invalidate the legacy provider snapshot",
      )
      expect(updated.limit.context).toBe(140_000)
      expect(updated.contextInfo).toEqual({ source: "endpoint" })
      expect(updated.api.id).toBe("vendor/model-alias")
      expect(first.limit.context).toBe(65_536)
      expect(first.effortInfo?.status).toBe("unknown")
      fixture.state.status = 503
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const retained = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("vendor/model-alias"),
      )
      expect(retained.limit.context).toBe(140_000)
      expect(retained.contextInfo).toEqual({ source: "endpoint" })
      expect(Object.keys(retained.variants ?? {})).toEqual(["high"])
    }),
    fixture,
    15_000,
  )
}

{
  const fixture = endpoint({ catalogProvider: "deepseek", model: "deepseek-v4.1-flash" }, [])
  fixture.state.status = 404
  it.instance(
    "legacy unavailable model discovery retains documented DeepSeek effort fallback",
    Effect.gen(function* () {
      const discovery = yield* ModelDiscovery.Service
      yield* discovery.refresh(fixture.state.item)
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(
        ProviderV2.ID.make("discoveryrelay"),
        ModelV2.ID.make("deepseek-v4.1-flash"),
      )
      expect(model.api.id).toBe("deepseek-v4.1-flash")
      expect(model.limit.context).toBe(65_536)
      expect(model.contextInfo).toEqual({ source: "fallback" })
      expect(model.effortInfo).toEqual({ source: "family", status: "known" })
      expect(Object.keys(model.variants ?? {})).toEqual(["none", "low", "high", "max"])
    }),
    fixture,
    15_000,
  )
}
