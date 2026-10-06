import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { Catalog } from "@stodex-ai/core/catalog"
import { Config } from "@stodex-ai/core/config"
import { ConfigProviderPlugin } from "@stodex-ai/core/config/plugin/provider"
import { Integration } from "@stodex-ai/core/integration"
import { ModelV2 } from "@stodex-ai/core/model"
import { PluginV2 } from "@stodex-ai/core/plugin"
import { PluginHost } from "@stodex-ai/core/plugin/host"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)

it.effect("prunes unconfigured providers before materializing their deferred models", () =>
  Effect.gen(function* () {
    const catalog = yield* Catalog.Service
    const loaded: string[] = []
    const selected = { provider: "active" }
    yield* catalog.transform((editor) => {
      for (const id of ["active", "unused"]) {
        const providerID = ProviderV2.ID.make(id)
        editor.model.defer(providerID, (models) => {
          loaded.push(id)
          models.set(
            ModelV2.ID.make("model"),
            ModelV2.Info.empty(providerID, ModelV2.ID.make("model")) as ModelV2.MutableInfo,
          )
        })
      }
    })
    yield* addPlugin(
      Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: Schema.decodeUnknownSync(Config.Info)({ providers: { [selected.provider]: {} } }),
            }),
          ]),
      }),
    )
    expect(loaded).toEqual(["active"])
    expect((yield* catalog.provider.all()).map((provider) => String(provider.id))).toEqual(["active"])
    selected.provider = "unused"
    yield* catalog.reload()
    expect(loaded).toEqual(["active", "unused"])
    expect((yield* catalog.model.available()).map((model) => String(model.providerID))).toEqual(["unused"])
  }),
)

const addPlugin = Effect.fn(function* (config: Config.Interface) {
  const plugin = yield* PluginV2.Service
  const host = yield* PluginHost.make(plugin)
  yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provideService(Config.Service, config))
})

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

function withEnv<A, E, R>(vars: Record<string, string | undefined>, effect: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
      Object.entries(vars).forEach(([key, value]) => {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
      return previous
    }),
    effect,
    (previous) =>
      Effect.sync(() =>
        Object.entries(previous).forEach(([key, value]) => {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }),
      ),
  )
}

function request(headers: Record<string, string>, variant?: string) {
  return {
    headers,
    variant,
  }
}

const decode = Schema.decodeUnknownSync(Config.Info)

describe("ConfigProviderPlugin.Plugin", () => {
  for (const disabled of [false, true]) {
    it.effect(`explicit retired model APIs preserve status and respect disabled=${disabled}`, () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Service
        const sourceID = ProviderV2.ID.make("retired-catalog")
        const providerID = ProviderV2.ID.make("relay")
        const modelID = ModelV2.ID.make("retired-model")
        yield* catalog.transform((editor) =>
          editor.model.update(sourceID, modelID, (model) => {
            model.status = "deprecated"
            model.enabled = false
          }),
        )
        expect(yield* catalog.model.available()).toEqual([])
        yield* addPlugin(
          Config.Service.of({
            entries: () =>
              Effect.succeed([
                new Config.Document({
                  type: "document",
                  info: decode({
                    models: [
                      {
                        providerName: "Relay",
                        catalogProvider: sourceID,
                        model: modelID,
                        apiFormat: "openai_chat",
                        baseUrl: "https://relay.test/v1",
                        apiKey: "test-key",
                      },
                    ],
                    providers: {
                      [sourceID]: {},
                      [providerID]: { models: { [modelID]: disabled ? { disabled: true } : {} } },
                    },
                  }),
                }),
              ]),
          }),
        )
        expect(yield* catalog.model.get(providerID, modelID)).toMatchObject({
          status: "deprecated",
          enabled: !disabled,
          api: { url: "https://relay.test/v1" },
        })
        expect((yield* catalog.model.available()).map((model) => model.providerID)).toEqual(
          disabled ? [] : [providerID],
        )
        expect((yield* catalog.model.get(sourceID, modelID))?.enabled).toBe(false)
      }),
    )
  }

  it.effect("removes Zen from saved configuration and falls back to a configured provider", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const integrations = yield* Integration.Service
      yield* integrations.transform((draft) =>
        draft.update(Integration.ID.make("opencode"), (item) => {
          item.name = "OpenCode Zen"
        }),
      )
      yield* addPlugin(
        Config.Service.of({
          entries: () =>
            Effect.succeed([
              new Config.Document({
                type: "document",
                info: decode({
                  model: "opencode/free-model",
                  providers: {
                    opencode: {
                      env: ["OPENCODE_API_KEY"],
                      api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: "https://opencode.ai/zen/v1" },
                      request: { body: { apiKey: "saved-zen-key" } },
                      models: { "free-model": { name: "Free model" } },
                    },
                    custom: { models: { chat: { name: "Configured model" } } },
                  },
                }),
              }),
            ]),
        }),
      )
      expect(yield* catalog.provider.get(ProviderV2.ID.stodex)).toBeUndefined()
      expect(yield* integrations.get(Integration.ID.make("opencode"))).toBeUndefined()
      expect((yield* catalog.model.default())?.providerID).toBe(ProviderV2.ID.make("custom"))
      yield* catalog.reload()
      yield* integrations.reload()
      expect(yield* catalog.provider.get(ProviderV2.ID.stodex)).toBeUndefined()
      expect(yield* integrations.get(Integration.ID.make("opencode"))).toBeUndefined()
    }),
  )

  it.effect("removes disabled variants from the catalog and clears a disabled default", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* addPlugin(
        Config.Service.of({
          entries: () =>
            Effect.succeed([
              new Config.Document({
                type: "document",
                info: decode({
                  providers: {
                    custom: {
                      models: {
                        chat: {
                          request: { variant: "high" },
                          variants: [{ id: "high", body: { reasoning: { effort: "high" } } }, { id: "low" }],
                        },
                      },
                    },
                  },
                }),
              }),
              new Config.Document({
                type: "document",
                info: decode({
                  providers: {
                    custom: {
                      models: {
                        chat: {
                          variants: [{ id: "high", disabled: true }],
                        },
                      },
                    },
                  },
                }),
              }),
            ]),
        }),
      )
      const selected = required(yield* catalog.model.get(ProviderV2.ID.make("custom"), ModelV2.ID.make("chat")))
      expect(selected.variants.map((item) => item.id)).toEqual([ModelV2.VariantID.make("low")])
      expect(selected.request.variant).toBeUndefined()
    }),
  )
  it.effect("keeps capabilities and disabled effort overrides across later OMP policy changes", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* addPlugin(
        Config.Service.of({
          entries: () =>
            Effect.succeed([
              new Config.Document({
                type: "document",
                info: decode({
                  providers: {
                    anthropic: {
                      api: { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://api.anthropic.com/v1" },
                      models: {
                        "claude-opus-4-6": {
                          capabilities: { tools: true, reasoning: true, input: ["text", "image"], output: ["text"] },
                          request: { variant: "max" },
                          variants: [
                            { id: "max", disabled: true },
                            { id: "high", headers: { first: "kept" } },
                          ],
                        },
                      },
                    },
                  },
                }),
              }),
              new Config.Document({
                type: "document",
                info: decode({
                  providers: {
                    anthropic: {
                      models: {
                        "claude-opus-4-6": {
                          capabilities: { reasoning: true },
                          compat: { supportsEffort: true },
                          variants: [{ id: "high", headers: { second: "kept" } }],
                        },
                      },
                    },
                  },
                }),
              }),
            ]),
        }),
      )
      const model = required(
        yield* catalog.model.get(ProviderV2.ID.make("anthropic"), ModelV2.ID.make("claude-opus-4-6")),
      )
      expect(model.capabilities).toEqual({ tools: true, reasoning: true, input: ["text", "image"], output: ["text"] })
      expect(model.variants.some((variant) => variant.id === "max")).toBe(false)
      expect(model.thinking?.efforts).not.toContain("max")
      expect(model.request.variant).toBeUndefined()
      expect(model.variants.find((variant) => variant.id === "high")?.headers).toEqual({
        first: "kept",
        second: "kept",
      })
    }),
  )
  it.effect("does not inject providers or models when none are configured", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: decode({}),
            }),
          ]),
      })

      yield* addPlugin(config)

      expect(yield* catalog.provider.all()).toEqual([])
      expect(yield* catalog.model.all()).toEqual([])
    }),
  )

  it.effect("keeps configured model variant bodies unchanged", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("custom")
      const modelID = ModelV2.ID.make("alpha-gpt-next")
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: decode({
                providers: {
                  custom: {
                    api: { type: "aisdk", package: "@ai-sdk/openai", url: "https://custom.test/v1" },
                    models: {
                      "alpha-gpt-next": {
                        variants: [
                          {
                            id: "high",
                            body: {
                              reasoningEffort: "high",
                              reasoningSummary: "auto",
                              include: ["reasoning.encrypted_content"],
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            }),
          ]),
      })

      yield* addPlugin(config)

      const model = required(yield* catalog.model.get(providerID, modelID))
      expect(model.variants).toMatchObject([
        {
          id: "high",
          body: {
            reasoningEffort: "high",
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        },
      ])
    }),
  )

  it.effect("keeps layered model variant bodies unchanged", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("custom")
      const modelID = ModelV2.ID.make("alpha-gpt-next")
      const config = Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: decode({
                providers: {
                  custom: {
                    api: { type: "aisdk", package: "@ai-sdk/openai", url: "https://custom.test/v1" },
                  },
                },
              }),
            }),
            new Config.Document({
              type: "document",
              info: decode({
                providers: {
                  custom: {
                    models: {
                      "alpha-gpt-next": {
                        variants: [{ id: "high", body: { reasoningEffort: "high" } }],
                      },
                    },
                  },
                },
              }),
            }),
          ]),
      })

      yield* addPlugin(config)

      const model = required(yield* catalog.model.get(providerID, modelID))
      expect(model.variants[0]).toMatchObject({
        id: "high",
        body: { reasoningEffort: "high" },
      })
    }),
  )

  it.effect("loads configured providers and applies later model overrides", () =>
    withEnv({ CUSTOM_API_KEY: "secret" }, () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Service
        const integrations = yield* Integration.Service
        const providerID = ProviderV2.ID.make("custom")
        const modelID = ModelV2.ID.make("chat")
        const config = Config.Service.of({
          entries: () =>
            Effect.succeed([
              new Config.Document({
                type: "document",
                info: decode({
                  model: "custom/first",
                  providers: {
                    custom: {
                      name: "Configured",
                      env: ["CUSTOM_API_KEY"],
                      api: { type: "native", settings: {} },
                      request: request({ first: "first", shared: "first" }),
                      models: {
                        chat: {
                          name: "First",
                          capabilities: { tools: true, input: ["text"], output: ["text"] },
                          disabled: true,
                          limit: { context: 100, output: 50 },
                          cost: { input: 1, output: 2 },
                          request: request({ first: "first", shared: "first" }, "retained"),
                          variants: [
                            {
                              id: "fast",
                              headers: { first: "first", shared: "first" },
                            },
                          ],
                        },
                      },
                    },
                  },
                }),
              }),
              new Config.Document({
                type: "document",
                info: decode({
                  model: "custom/default",
                  providers: {
                    custom: {
                      api: { type: "aisdk", package: "custom-sdk", url: "https://example.test" },
                      request: request({ last: "last", shared: "last" }),
                      models: {
                        default: {
                          name: "Default",
                        },
                        chat: {
                          api: { id: "api-chat" },
                          name: "Last",
                          limit: { output: 75 },
                          request: request({ last: "last", shared: "last" }),
                          variants: [
                            {
                              id: "fast",
                              headers: { last: "last", shared: "last" },
                            },
                            {
                              id: "slow",
                              headers: { slow: "slow" },
                            },
                          ],
                        },
                      },
                    },
                  },
                }),
              }),
              new Config.Document({
                type: "document",
                info: decode({
                  providers: {
                    custom: { name: "Renamed" },
                  },
                }),
              }),
            ]),
        })

        yield* addPlugin(config)

        const provider = required(yield* catalog.provider.get(providerID))
        const model = required(yield* catalog.model.get(providerID, modelID))
        expect((yield* catalog.model.default())?.id).toBe(ModelV2.ID.make("default"))
        expect(provider.name).toBe("Renamed")
        expect((yield* integrations.get(Integration.ID.make("custom")))?.methods).toContainEqual({
          type: "env",
          names: ["CUSTOM_API_KEY"],
        })
        expect((yield* integrations.get(Integration.ID.make("custom")))?.name).toBe("Renamed")
        expect(provider.disabled).toBeUndefined()
        expect(provider.api).toEqual({ type: "aisdk", package: "custom-sdk", url: "https://example.test" })
        expect(provider.request.headers).toEqual({ first: "first", shared: "last", last: "last" })
        expect(model.api.id).toBe(ModelV2.ID.make("api-chat"))
        expect(model.name).toBe("Last")
        expect(model.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] })
        expect(model.enabled).toBe(false)
        expect(model.limit).toEqual({ context: 100, output: 75 })
        expect(model.cost).toEqual([{ input: 1, output: 2, cache: { read: 0, write: 0 }, tier: undefined }])
        expect(model.request.headers).toEqual({ first: "first", shared: "last", last: "last" })
        expect(model.request.variant).toBe("retained")
        expect(model.variants.map((variant) => variant.id)).toEqual([
          ModelV2.VariantID.make("fast"),
          ModelV2.VariantID.make("slow"),
        ])
        expect(model.variants[0]?.headers).toEqual({ first: "first", shared: "last", last: "last" })
        expect(model.variants[1]?.headers).toEqual({ slow: "slow" })
      }),
    ),
  )
})
