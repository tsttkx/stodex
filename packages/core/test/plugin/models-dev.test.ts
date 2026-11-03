import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { Catalog } from "@stodex-ai/core/catalog"
import { Config } from "@stodex-ai/core/config"
import { ConfigProviderPlugin } from "@stodex-ai/core/config/plugin/provider"
import { Integration } from "@stodex-ai/core/integration"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Flag } from "@stodex-ai/core/flag/flag"
import { Location } from "@stodex-ai/core/location"
import { ModelV2 } from "@stodex-ai/core/model"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import { ModelsDevPlugin } from "@stodex-ai/core/plugin/models-dev"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { catalogHost, host, integrationHost } from "./host"
import { LLM } from "@stodex-ai/llm"
import { LLMClient } from "@stodex-ai/llm/route"
import { SessionRunnerModel } from "../../src/session/runner/model"
import { SessionSchema } from "../../src/session/schema"

const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make(import.meta.dir) })),
)
const layer = AppNodeBuilder.build(
  LayerNode.group([Catalog.node, Integration.node, EventV2.node, ModelDiscovery.node]),
  [
    [Location.node, locationLayer],
    [
      ModelDiscovery.node,
      Layer.succeed(
        ModelDiscovery.Service,
        ModelDiscovery.Service.of({
          lookup: () => Effect.succeed(undefined),
          refresh: () => Effect.void,
          changes: Stream.empty,
        }),
      ),
    ],
  ],
)
const it = testEffect(layer)

describe("ModelsDevPlugin", () => {
  it.effect("online efforts survive aliases, local endpoints, protocol changes and catalog refresh", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const integrations = yield* Integration.Service
      const pluginHost = host({ catalog: catalogHost(catalog), integration: integrationHost(integrations) })
      const online = { efforts: ["low", "high", "max"] }
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            deepseek: {
              id: "deepseek",
              name: "DeepSeek",
              env: [],
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.deepseek.com",
              models: Object.fromEntries(
                ["deepseek-flash", "future-model-alias"].map((id) => [
                  id,
                  {
                    id,
                    name: id,
                    release_date: "2026-10-17",
                    attachment: false,
                    reasoning: true,
                    tool_call: true,
                    reasoning_options: [
                      { type: "toggle" as const },
                      { type: "effort" as const, values: [...online.efforts] },
                    ],
                    limit: { context: 1_048_576, output: 131_072 },
                  },
                ]),
              ),
            },
          }),
        refresh: () => Effect.succeed({ status: "not_modified", source: "cache", hash: "test" }),
        status: () => Effect.succeed({ source: "cache", loadedAt: 0, hash: "test" }),
      })
      const formats = ["openai_chat", "openai_responses", "anthropic_messages"] as const
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: Schema.decodeUnknownSync(Config.Info)({
                models: formats.flatMap((apiFormat) =>
                  ["deepseek-flash", "future-model-alias"].map((model) => ({
                    providerName: apiFormat,
                    catalogProvider: "deepseek",
                    model,
                    apiFormat,
                    baseUrl: "https://api.deepseek.com",
                    apiKey: "test-only-key",
                  })),
                ),
                providers: {
                  openai_chat: {
                    models: {
                      "future-model-alias": {
                        api: {
                          type: "aisdk",
                          package: "@ai-sdk/openai-compatible",
                          url: "https://api.deepseek.com/v1",
                        },
                      },
                    },
                  },
                },
              }),
            }),
          ]),
      })
      yield* ModelsDevPlugin.effect(pluginHost).pipe(Effect.provideService(ModelsDev.Service, models))
      yield* ConfigProviderPlugin.Plugin.effect(pluginHost).pipe(Effect.provideService(Config.Service, config))
      for (const format of formats) {
        for (const id of ["deepseek-flash", "future-model-alias"]) {
          const model = (yield* catalog.model.get(ProviderV2.ID.make(format), ModelV2.ID.make(id)))!
          expect(model.thinking?.efforts).toEqual(["low", "high", "max"])
          expect(model.variants.map((v) => v.id)).toEqual(
            ["none", "low", "high", "max"].map((id) => ModelV2.VariantID.make(id)),
          )
          for (const [requested, expected] of [
            ["minimal", "low"],
            ["low", "low"],
            ["medium", "high"],
            ["high", "high"],
            ["xhigh", "high"],
            ["max", "max"],
            ["ultra", "max"],
          ]) {
            const resolved = yield* SessionRunnerModel.resolve(
              {
                model: { providerID: model.providerID, id: model.id, variant: ModelV2.VariantID.make(requested) },
              } as SessionSchema.Info,
              model,
            )
            const prepared = yield* LLMClient.prepare<Record<string, unknown>>(
              LLM.request({
                model: resolved,
                prompt: "Check effort",
                ...SessionRunnerModel.runtimeOptions(resolved),
              }),
            )
            expect(
              format === "openai_chat"
                ? prepared.body.reasoning_effort
                : format === "openai_responses"
                  ? (prepared.body.reasoning as { effort: string }).effort
                  : (prepared.body.output_config as { effort: string } | undefined)?.effort,
            ).toBe(expected)
          }
        }
      }
      online.efforts = ["low", "max"]
      yield* catalog.reload()
      const refreshed = (yield* catalog.model.get(
        ProviderV2.ID.make("openai_responses"),
        ModelV2.ID.make("deepseek-flash"),
      ))!
      expect(refreshed.thinking?.efforts).toEqual(["low", "max"])
      const rejected = yield* SessionRunnerModel.resolve(
        {
          model: { providerID: refreshed.providerID, id: refreshed.id, variant: ModelV2.VariantID.make("high") },
        } as SessionSchema.Info,
        refreshed,
      ).pipe(Effect.flip)
      expect(rejected._tag).toBe("SessionRunnerModel.VariantUnavailableError")
    }),
  )

  it.effect("defers unused models and keeps baseline policy independent of later provider API changes", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const integrations = yield* Integration.Service
      const reads: string[] = []
      const providerID = ProviderV2.ID.make("acme")
      const modelID = ModelV2.ID.make("gpt-5.4")
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            acme: {
              id: "acme",
              name: "Acme",
              env: ["UNCONFIGURED_ACME_KEY"],
              npm: "@ai-sdk/openai",
              api: "https://api.acme.test/v1",
              get models() {
                reads.push("acme")
                return {
                  "gpt-5.4": {
                    id: "gpt-5.4",
                    name: "GPT-5.4",
                    release_date: "2026-01-01",
                    attachment: true,
                    reasoning: true,
                    tool_call: true,
                    limit: { context: 1_000_000, output: 128_000 },
                  },
                }
              },
            },
          }),
        refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test" }),
        status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test" }),
      })
      yield* ModelsDevPlugin.effect(
        host({
          catalog: catalogHost(catalog),
          integration: integrationHost(integrations),
        }),
      ).pipe(Effect.provideService(ModelsDev.Service, models))
      expect((yield* catalog.provider.all()).length).toBe(1)
      expect(yield* catalog.model.available()).toEqual([])
      expect(reads).toEqual([])
      yield* catalog.transform((editor) =>
        editor.provider.update(providerID, (provider) => {
          provider.api = { type: "aisdk", package: "@ai-sdk/openai-compatible", url: "https://relay.test/v1" }
        }),
      )
      expect(reads).toEqual([])
      const model = yield* catalog.model.get(providerID, modelID)
      expect(model?.variants.find((variant) => variant.id === "high")?.body).toEqual({ reasoning: { effort: "high" } })
      yield* catalog.model.get(providerID, modelID)
      expect(reads).toEqual(["acme"])
    }),
  )

  it.effect("excludes retired models and their modes after catalog refresh", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const integrations = yield* Integration.Service
      let retired = false
      const row = {
        name: "Free model",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        cost: { input: 0, output: 0 },
        limit: { context: 200000, output: 32000 },
      }
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            acme: {
              id: "acme",
              name: "Acme",
              env: [],
              npm: "@ai-sdk/openai-compatible",
              api: "https://acme.test/v1",
              models: {
                "glm-4.7-free": {
                  ...row,
                  id: "glm-4.7-free",
                  status: retired ? "deprecated" : undefined,
                  experimental: { modes: { fast: { provider: { body: { service_tier: "priority" } } } } },
                },
                "current-free": { ...row, id: "current-free" },
              },
            },
          }),
        refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test" }),
        status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test" }),
      })
      yield* ModelsDevPlugin.effect(
        host({ catalog: catalogHost(catalog), integration: integrationHost(integrations) }),
      ).pipe(Effect.provideService(ModelsDev.Service, models))
      yield* catalog.transform((draft) =>
        draft.model.default.set(ProviderV2.ID.make("acme"), ModelV2.ID.make("glm-4.7-free")),
      )
      expect((yield* catalog.model.default())?.id).toBe(ModelV2.ID.make("glm-4.7-free"))
      expect((yield* catalog.model.available()).map((model) => String(model.id))).toContain("glm-4.7-free-fast")
      retired = true
      yield* catalog.reload()
      expect((yield* catalog.model.available()).map((model) => String(model.id))).toEqual(["current-free"])
      expect((yield* catalog.model.default())?.id).toBe(ModelV2.ID.make("current-free"))
      expect(yield* catalog.model.get(ProviderV2.ID.make("acme"), ModelV2.ID.make("glm-4.7-free"))).toMatchObject({
        status: "deprecated",
        enabled: false,
      })
      retired = false
      yield* catalog.reload()
      expect((yield* catalog.model.available()).map((model) => String(model.id))).toContain("glm-4.7-free")
    }),
  )

  it.effect("projects models.dev modes as separate models instead of variants", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const catalog = yield* Catalog.Service
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            acme: {
              id: "acme",
              name: "Acme",
              env: [],
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.acme.test/v1",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  family: "gpt",
                  release_date: "2026-01-01",
                  attachment: false,
                  reasoning: true,
                  reasoning_options: [
                    { type: "effort", values: [null, "low"] },
                    { type: "budget_tokens", min: 1_024 },
                    { type: "budget_tokens", max: 32_768 },
                    { type: "budget_tokens" },
                  ],
                  temperature: true,
                  tool_call: true,
                  cost: {
                    input: 2.5,
                    output: 15,
                    tiers: [
                      {
                        tier: { type: "context", size: 272_000 },
                        input: 3,
                        output: 18,
                        cache_read: 0.25,
                      },
                    ],
                    context_over_200k: { input: 5, output: 22.5, cache_read: 0.5 },
                  },
                  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
                  experimental: {
                    modes: {
                      fast: {
                        cost: { input: 5, output: 30, cache_read: 0.5 },
                        provider: {
                          headers: { "x-mode": "fast" },
                          body: { service_tier: "priority" },
                        },
                      },
                    },
                  },
                },
              },
            },
          } satisfies Record<string, ModelsDev.Provider>),
        refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test" }),
        status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test" }),
      })

      yield* ModelsDevPlugin.effect(
        host({
          catalog: catalogHost(catalog),
          integration: integrationHost(integrations),
        }),
      ).pipe(Effect.provideService(ModelsDev.Service, models))

      const providerID = ProviderV2.ID.make("acme")
      const base = yield* catalog.model.get(providerID, ModelV2.ID.make("gpt-5.4"))
      const fast = yield* catalog.model.get(providerID, ModelV2.ID.make("gpt-5.4-fast"))

      expect(base?.variants.map((variant) => variant.id)).toEqual(["low"].map((id) => ModelV2.VariantID.make(id)))
      expect(base?.request.body).toEqual({})
      expect(fast).toMatchObject({
        id: "gpt-5.4-fast",
        providerID: "acme",
        name: "GPT-5.4 Fast",
        api: { id: "gpt-5.4" },
        request: {
          headers: { "x-mode": "fast" },
          body: { service_tier: "priority" },
        },
        variants: base?.variants,
      })
      expect(fast?.cost).toEqual([
        { input: 5, output: 30, cache: { read: 0.5, write: 0 } },
        {
          tier: { type: "context", size: 272_000 },
          input: 3,
          output: 18,
          cache: { read: 0.25, write: 0 },
        },
        {
          tier: { type: "context", size: 200_000 },
          input: 5,
          output: 22.5,
          cache: { read: 0.5, write: 0 },
        },
      ])
    }),
  )

  it.effect("keeps online model metadata when config supplies only URL and key", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const catalog = yield* Catalog.Service
      const online = {
        name: "Reasoning Model",
        context: 1_000_000,
        output: 64_000,
      }
      const pluginHost = host({
        catalog: catalogHost(catalog),
        integration: integrationHost(integrations),
      })
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            opencode: {
              id: "opencode",
              name: "OpenCode Zen",
              env: ["STODEX_API_KEY"],
              models: {
                "free-model": {
                  id: "free-model",
                  name: "Free model",
                  release_date: "2026-01-01",
                  attachment: false,
                  reasoning: false,
                  tool_call: true,
                  limit: { context: 200_000, output: 32_000 },
                  cost: { input: 0, output: 0 },
                },
              },
            },
            acme: {
              id: "acme",
              name: "Acme",
              env: ["ACME_API_KEY"],
              npm: "@ai-sdk/openai-compatible",
              api: "https://catalog.acme.test/v1",
              models: {
                "reasoning-model": {
                  id: "reasoning-model",
                  name: online.name,
                  release_date: "2026-01-01",
                  attachment: false,
                  reasoning: true,
                  temperature: false,
                  tool_call: true,
                  limit: { context: online.context, output: online.output },
                },
              },
            },
          } satisfies Record<string, ModelsDev.Provider>),
        refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test" }),
        status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test" }),
      })
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: Schema.decodeUnknownSync(Config.Info)({
                models: [
                  {
                    providerName: "Acme",
                    catalogProvider: "acme",
                    model: "reasoning-model",
                    apiFormat: "openai_chat",
                    baseUrl: "https://relay.acme.test/v1",
                    apiKey: "secret",
                  },
                ],
              }),
            }),
          ]),
      })

      yield* ModelsDevPlugin.effect(pluginHost).pipe(Effect.provideService(ModelsDev.Service, models))
      expect(yield* catalog.provider.get(ProviderV2.ID.stodex)).toBeUndefined()
      expect(yield* integrations.get(Integration.ID.make("opencode"))).toBeUndefined()
      yield* ConfigProviderPlugin.Plugin.effect(pluginHost).pipe(Effect.provideService(Config.Service, config))

      const providerID = ProviderV2.ID.make("acme")
      const model = yield* catalog.model.get(providerID, ModelV2.ID.make("reasoning-model"))
      expect(model?.api).toMatchObject({
        package: "@ai-sdk/openai-compatible",
        url: "https://relay.acme.test/v1",
      })
      expect(model?.limit).toEqual({ context: 1_000_000, output: 64_000 })
      expect((yield* catalog.model.available()).map((item) => item.id)).toContain(ModelV2.ID.make("reasoning-model"))
      expect(yield* catalog.provider.get(ProviderV2.ID.stodex)).toBeUndefined()

      online.name = "Reasoning Model Updated"
      online.context = 1_500_000
      online.output = 96_000
      yield* catalog.reload()

      const refreshed = yield* catalog.model.get(providerID, ModelV2.ID.make("reasoning-model"))
      expect(yield* catalog.provider.get(ProviderV2.ID.stodex)).toBeUndefined()
      expect(refreshed?.name).toBe("Reasoning Model Updated")
      expect(refreshed?.limit).toEqual({ context: 1_500_000, output: 96_000 })
      expect(refreshed?.api.url).toBe("https://relay.acme.test/v1")
      expect(refreshed?.request.body.apiKey).toBe("secret")
    }),
  )

  it.effect("materializes one exact online model into isolated local model APIs", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const catalog = yield* Catalog.Service
      const pluginHost = host({
        catalog: catalogHost(catalog),
        integration: integrationHost(integrations),
      })
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            openai: {
              id: "openai",
              name: "OpenAI",
              env: ["OPENAI_API_KEY"],
              npm: "@ai-sdk/openai",
              api: "https://api.openai.com/v1",
              models: {
                "gpt-5.6-sol": {
                  id: "gpt-5.6-sol",
                  name: "GPT-5.6 Sol",
                  release_date: "2026-08-01",
                  attachment: true,
                  reasoning: true,
                  reasoning_options: [{ type: "effort", values: ["low", "high", "xhigh", "max"] }],
                  temperature: false,
                  tool_call: true,
                  limit: { context: 1_000_000, output: 128_000 },
                },
              },
            },
          } satisfies Record<string, ModelsDev.Provider>),
        refresh: () => Effect.succeed({ status: "not_modified", source: "snapshot", hash: "test" }),
        status: () => Effect.succeed({ source: "snapshot", loadedAt: 0, hash: "test" }),
      })
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: Schema.decodeUnknownSync(Config.Info)({
                models: [
                  {
                    providerName: "CodeMao",
                    catalogProvider: "openai",
                    model: "gpt-5.6-sol",
                    apiFormat: "openai_chat",
                    baseUrl: "https://codemao.test/v1",
                    apiKey: "codemao-key",
                    effort: ["max", "low"],
                    contextWindow: 200_000,
                    autoCompactTokens: 160_000,
                  },
                  {
                    providerName: "RightCode",
                    catalogProvider: "openai",
                    model: "gpt-5.6-sol",
                    apiFormat: "openai_responses",
                    baseUrl: "https://rightcode.test/v1",
                    apiKey: "rightcode-key",
                    effort: ["high", "xhigh"],
                  },
                ],
              }),
            }),
          ]),
      })

      yield* ModelsDevPlugin.effect(pluginHost).pipe(Effect.provideService(ModelsDev.Service, models))
      yield* ConfigProviderPlugin.Plugin.effect(pluginHost).pipe(Effect.provideService(Config.Service, config))

      const codemao = yield* catalog.model.get(ProviderV2.ID.make("codemao"), ModelV2.ID.make("gpt-5.6-sol"))
      const rightcode = yield* catalog.model.get(ProviderV2.ID.make("rightcode"), ModelV2.ID.make("gpt-5.6-sol"))
      expect(codemao).toMatchObject({
        providerID: "codemao",
        name: "GPT-5.6 Sol",
        api: { package: "@ai-sdk/openai-compatible", url: "https://codemao.test/v1" },
        limit: { context: 200_000, output: 128_000 },
        autoCompactTokens: 160_000,
      })
      expect(rightcode).toMatchObject({
        providerID: "rightcode",
        name: "GPT-5.6 Sol",
        api: { package: "@ai-sdk/openai", url: "https://rightcode.test/v1" },
        limit: { context: 1_000_000, output: 128_000 },
      })
      expect(codemao?.request.body.apiKey).toBe("codemao-key")
      expect(codemao?.request.body).not.toHaveProperty("contextWindow")
      expect(codemao?.request.body).not.toHaveProperty("autoCompactTokens")
      expect(rightcode?.autoCompactTokens).toBeUndefined()
      expect(rightcode?.request.body.apiKey).toBe("rightcode-key")
      expect(rightcode?.request.body).toMatchObject({
        store: false,
        include: ["reasoning.encrypted_content"],
        reasoning: { summary: "auto" },
      })
      expect(codemao?.variants).toEqual([
        { id: ModelV2.VariantID.make("max"), headers: {}, body: { reasoning_effort: "max" } },
        { id: ModelV2.VariantID.make("low"), headers: {}, body: { reasoning_effort: "low" } },
      ])
      expect(rightcode?.variants).toEqual([
        {
          id: ModelV2.VariantID.make("high"),
          headers: {},
          body: {
            reasoning: { effort: "high" },
          },
        },
        {
          id: ModelV2.VariantID.make("xhigh"),
          headers: {},
          body: {
            reasoning: { effort: "xhigh" },
          },
        },
      ])
      expect(yield* catalog.provider.get(ProviderV2.ID.openai)).toBeUndefined()
    }),
  )

  it.effect("registers key methods for providers with environment variables", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = {
          path: Flag.STODEX_MODELS_PATH,
          disabled: Flag.STODEX_DISABLE_MODELS_FETCH,
        }
        Flag.STODEX_MODELS_PATH = path.join(import.meta.dir, "fixtures", "models-dev.json")
        Flag.STODEX_DISABLE_MODELS_FETCH = true
        return previous
      }),
      () =>
        Effect.gen(function* () {
          const integrations = yield* Integration.Service
          const catalog = yield* Catalog.Service
          yield* ModelsDevPlugin.effect(
            host({
              catalog: catalogHost(catalog),
              integration: integrationHost(integrations),
            }),
          )
          expect(yield* integrations.list()).toEqual([
            new Integration.Info({
              id: Integration.ID.make("acme"),
              name: "Acme",
              methods: [
                { type: "key" },
                {
                  type: "env",
                  names: ["ACME_API_KEY"],
                },
              ],
              connections: [],
            }),
          ])
        }).pipe(Effect.provide(AppNodeBuilder.build(ModelsDev.node))),
      (previous) =>
        Effect.sync(() => {
          Flag.STODEX_MODELS_PATH = previous.path
          Flag.STODEX_DISABLE_MODELS_FETCH = previous.disabled
        }),
    ),
  )
})
