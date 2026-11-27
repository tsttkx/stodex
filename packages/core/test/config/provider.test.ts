import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Headers } from "effect/unstable/http"
import { Catalog } from "@stodex-ai/core/catalog"
import { Config } from "@stodex-ai/core/config"
import { ConfigProviderPlugin } from "@stodex-ai/core/config/plugin/provider"
import { Integration } from "@stodex-ai/core/integration"
import { ModelV2 } from "@stodex-ai/core/model"
import { PluginV2 } from "@stodex-ai/core/plugin"
import { PluginHost } from "@stodex-ai/core/plugin/host"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ConfigMigrateV1 } from "@stodex-ai/core/v1/config/migrate"
import { LLM } from "@stodex-ai/llm"
import { LLMClient, RequestExecutor } from "@stodex-ai/llm/route"
import { SessionRunnerModel } from "@stodex-ai/core/session/runner/model"
import { SessionSchema } from "@stodex-ai/core/session/schema"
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
  it.effect("retains the selected video task for a custom provider after resolving transport defaults", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const info = Schema.decodeUnknownSync(Config.Info)(ConfigMigrateV1.migrate({
        provider: {
          studio: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://studio.example/v1", apiKey: "test-key" },
            models: { "shot-maker": { name: "Shot Maker", compat: { stodexTask: "video" } } },
          },
        },
      }))
      yield* addPlugin(Config.Service.of({
        entries: () => Effect.succeed([new Config.Document({ type: "document", info })]),
      }))
      const model = (yield* catalog.model.available()).find(row => row.id === "shot-maker")
      expect(model?.compat?.stodexTask).toBe("video")
    }),
  )

  for (const apiFormat of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
    it.effect(`normalizes configured default effort into the ${apiFormat} request without rewriting the model`, () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Service
        const modelID = ModelV2.ID.make("vendor/Case-Sensitive:Alias")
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
                        catalogProvider: "missing",
                        model: modelID,
                        apiFormat,
                        baseUrl: "https://relay.test/v1",
                        apiKey: "test-key",
                        effort: ["Low", "High", "Max"],
                        defaultEffort: "High",
                      },
                    ],
                  }),
                }),
              ]),
          }),
        )
        const model = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))
        expect(model.variants.map((variant) => String(variant.id))).toEqual(["low", "high", "max"])
        expect(model.request.variant).toBe("high")
        const resolved = yield* SessionRunnerModel.resolve(
          { model: { providerID: model.providerID, id: model.id } } as SessionSchema.Info,
          model,
        )
        const prepared = yield* LLMClient.prepare<Record<string, unknown>>(
          LLM.request({ model: resolved, prompt: "Hello", ...SessionRunnerModel.runtimeOptions(resolved) }),
        )
        expect(prepared.body.model).toBe(modelID)
        expect(
          apiFormat === "openai_chat"
            ? prepared.body.reasoning_effort
            : apiFormat === "openai_responses"
              ? prepared.body.reasoning
              : prepared.body.output_config,
        ).toEqual(apiFormat === "openai_chat" ? "high" : { effort: "high" })
      }),
    )
  }

  it.effect(
    "official and version-named DeepSeek models share catalog capacity while preserving distinct wire IDs",
    () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Service
        yield* catalog.transform((editor) =>
          editor.model.update(ProviderV2.ID.make("deepseek"), ModelV2.ID.make("deepseek-flash"), (model) => {
            model.limit = { context: 1_048_576, output: 393_216 }
            model.capabilities = { tools: true, reasoning: true, input: ["text", "image"], output: ["text"] }
            model.thinking = { mode: "effort", efforts: ["low", "high", "max"] }
            model.variants = ["low", "high", "max"].map((id) => ({
              id: ModelV2.VariantID.make(id),
              headers: {},
              body: { reasoning: { effort: id } },
            }))
          }),
        )
        const entries = [
          { providerName: "deepseek", model: "deepseek-flash" },
          { providerName: "cheap_dpsk", model: "deepseek-v4.1-flash" },
        ]
        yield* addPlugin(
          Config.Service.of({
            entries: () =>
              Effect.succeed([
                new Config.Document({
                  type: "document",
                  info: decode({
                    models: entries.map((entry) => ({
                      ...entry,
                      catalogProvider: "deepseek",
                      apiFormat: "openai_responses",
                      baseUrl: "https://example.test",
                      apiKey: "test-key",
                    })),
                  }),
                }),
              ]),
          }),
        )
        for (const entry of entries) {
          const model = required(
            yield* catalog.model.get(ProviderV2.ID.make(entry.providerName), ModelV2.ID.make(entry.model)),
          )
          expect(model.limit).toEqual({ context: 1_048_576, output: 393_216 })
          expect(model.contextInfo).toEqual({ source: "catalog" })
          const resolved = yield* SessionRunnerModel.resolve(
            {
              model: { providerID: model.providerID, id: model.id, variant: ModelV2.VariantID.make("max") },
            } as SessionSchema.Info,
            model,
          )
          const prepared = yield* LLMClient.prepare<Record<string, unknown>>(
            LLM.request({ model: resolved, prompt: "Hello", ...SessionRunnerModel.runtimeOptions(resolved) }),
          )
          expect(prepared.body.model).toBe(entry.model)
          expect(prepared.body.reasoning).toMatchObject({ effort: "max" })
        }
      }),
  )

  it.live(
    "sends unlisted model IDs and isolated credentials over real HTTP for all configured protocols",
    () =>
      Effect.gen(function* () {
        const received: { path: string; key: string | null; model: unknown }[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                const body = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
                  await request.json(),
                )
                const path = new URL(request.url).pathname
                received.push({
                  path,
                  key: request.headers.get("authorization") ?? request.headers.get("x-api-key"),
                  model: body.model,
                })
                const events = path.endsWith("/responses")
                  ? [{ type: "response.completed", response: {} }]
                  : path.endsWith("/messages")
                    ? [
                        {
                          type: "message_start",
                          message: {
                            id: "reply",
                            type: "message",
                            role: "assistant",
                            model: body.model,
                            content: [],
                            usage: { input_tokens: 1, output_tokens: 0 },
                          },
                        },
                        {
                          type: "message_delta",
                          delta: { stop_reason: "end_turn", stop_sequence: null },
                          usage: { output_tokens: 0 },
                        },
                        { type: "message_stop" },
                      ]
                    : [
                        {
                          id: "reply",
                          object: "chat.completion.chunk",
                          created: 0,
                          model: body.model,
                          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
                        },
                      ]
                return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
                  headers: { "content-type": "text/event-stream" },
                })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const catalog = yield* Catalog.Service
        const formats = ["openai_chat", "openai_responses", "anthropic_messages"] as const
        yield* addPlugin(
          Config.Service.of({
            entries: () =>
              Effect.succeed([
                new Config.Document({
                  type: "document",
                  info: decode({
                    models: formats.map((apiFormat) => ({
                      providerName: apiFormat,
                      catalogProvider: "unlisted",
                      model: "deepseek-v4.1-flash",
                      apiFormat,
                      baseUrl: `${server.url}${apiFormat}/v1`,
                      apiKey: `${apiFormat}-secret`,
                    })),
                  }),
                }),
              ]),
          }),
        )
        for (const format of formats) {
          const model = required(
            yield* catalog.model.get(ProviderV2.ID.make(format), ModelV2.ID.make("deepseek-v4.1-flash")),
          )
          const resolved = yield* SessionRunnerModel.resolve(
            { model: { providerID: model.providerID, id: model.id } } as SessionSchema.Info,
            model,
          )
          yield* LLMClient.generate(
            LLM.request({ model: resolved, prompt: "Hello", ...SessionRunnerModel.runtimeOptions(resolved) }),
          ).pipe(Effect.provide(LLMClient.layer.pipe(Layer.provide(RequestExecutor.fetchLayer))))
        }
        expect(received).toEqual(
          formats.map((format) => ({
            path: `/${format}/v1/${format === "openai_chat" ? "chat/completions" : format === "openai_responses" ? "responses" : "messages"}`,
            key: format === "anthropic_messages" ? `${format}-secret` : `Bearer ${format}-secret`,
            model: "deepseek-v4.1-flash",
          })),
        )
      }),
    15_000,
  )

  for (const format of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
    for (const existingProvider of [false, true]) {
      it.effect(`registers unlisted ${format} models with existing catalog provider=${existingProvider}`, () =>
        Effect.gen(function* () {
          const catalog = yield* Catalog.Service
          if (existingProvider) {
            yield* catalog.transform((editor) =>
              editor.model.update(ProviderV2.ID.make("deepseek"), ModelV2.ID.make("deepseek-v4-flash"), (model) => {
                model.name = "Unrelated catalog model"
                model.limit = { context: 1_000_000, output: 128_000 }
              }),
            )
          }
          const modelID = ModelV2.ID.make("vendor/DeepSeek-v4.1-flash:Custom")
          yield* addPlugin(
            Config.Service.of({
              entries: () =>
                Effect.succeed([
                  new Config.Document({
                    type: "document",
                    info: decode({
                      model: `relay/${modelID}`,
                      models: ["Relay", "Other"].map((providerName) => ({
                        providerName,
                        catalogProvider: "deepseek",
                        model: ` ${modelID} `,
                        apiFormat: format,
                        baseUrl: `https://${providerName.toLowerCase()}.test/v1`,
                        apiKey: `${providerName}-key`,
                        ...(providerName === "Other"
                          ? { effort: ["none", "max", "low"], contextWindow: 80_000, autoCompactTokens: 50_000 }
                          : {}),
                      })),
                    }),
                  }),
                ]),
            }),
          )
          expect((yield* catalog.model.available()).map((model) => model.id)).toEqual([modelID, modelID])
          expect((yield* catalog.model.default())?.id).toBe(modelID)
          for (const providerName of ["Relay", "Other"]) {
            const model = required(yield* catalog.model.get(ProviderV2.ID.make(providerName.toLowerCase()), modelID))
            expect(model.name).toBe(modelID)
            expect(model.api.id).toBe(modelID)
            expect(model.cost).toEqual([])
            expect(model.capabilities).toMatchObject({ tools: true, input: ["text"], output: ["text"] })
            expect(model.limit).toEqual({ context: providerName === "Relay" ? 65_536 : 80_000, output: 4_096 })
            expect(model.autoCompactTokens).toBe(providerName === "Relay" ? undefined : 50_000)
            expect(model.variants.map((variant) => String(variant.id))).toEqual(
              providerName === "Relay" ? [] : ["none", "max", "low"],
            )
            const resolved = yield* SessionRunnerModel.resolve(
              {
                model: {
                  providerID: model.providerID,
                  id: model.id,
                  ...(providerName === "Other" ? { variant: ModelV2.VariantID.make("max") } : {}),
                },
              } as SessionSchema.Info,
              model,
            )
            const request = LLM.request({
              model: resolved,
              prompt: "Hello",
              ...SessionRunnerModel.runtimeOptions(resolved),
            })
            const prepared = yield* LLMClient.prepare<Record<string, unknown>>(request)
            expect(prepared.body.model).toBe(modelID)
            expect(resolved.route.endpoint.baseURL).toBe(`https://${providerName.toLowerCase()}.test/v1`)
            const headers = yield* resolved.route.auth.apply({
              request,
              method: "POST",
              url: resolved.route.endpoint.baseURL!,
              body: "{}",
              headers: Headers.empty,
            })
            expect(format === "anthropic_messages" ? headers["x-api-key"] : headers.authorization).toBe(
              format === "anthropic_messages" ? `${providerName}-key` : `Bearer ${providerName}-key`,
            )
            if (providerName === "Relay") {
              expect(prepared.body.reasoning).toBeUndefined()
              expect(prepared.body.reasoning_effort).toBeUndefined()
              expect(prepared.body.output_config).toBeUndefined()
              expect(prepared.body.thinking).toBeUndefined()
              expect(prepared.body.include).toBeUndefined()
            }
            if (providerName === "Other") {
              expect(
                format === "openai_chat"
                  ? prepared.body.reasoning_effort
                  : format === "openai_responses"
                    ? prepared.body.reasoning
                    : prepared.body.output_config,
              ).toEqual(format === "openai_chat" ? "max" : { effort: "max" })
              expect(prepared.body.thinking).toBeUndefined()
              const rejected = yield* SessionRunnerModel.resolve(
                {
                  model: { providerID: model.providerID, id: model.id, variant: ModelV2.VariantID.make("high") },
                } as SessionSchema.Info,
                model,
              ).pipe(Effect.flip)
              expect(rejected._tag).toBe("SessionRunnerModel.VariantUnavailableError")
            }
          }
          yield* catalog.reload()
          expect((yield* catalog.model.default())?.id).toBe(modelID)
          expect((yield* catalog.model.available()).length).toBe(2)
        }),
      )
    }
  }

  it.effect("keeps configured wire IDs while inheriting exact catalog metadata", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((editor) =>
        editor.model.update(ProviderV2.ID.make("source"), ModelV2.ID.make("Alias"), (model) => {
          model.api.id = ModelV2.ID.make("catalog-wire-id")
          model.requestModelId = "another-wire-id"
          model.name = "Catalog Name"
          model.limit = { context: 123_456, output: 8_192 }
          model.capabilities = { tools: true, reasoning: true, input: ["text", "image"], output: ["text"] }
          model.thinking = { mode: "effort", efforts: ["high"], effortRouting: { high: "routed-wire-id" } }
          model.variants = [{ id: ModelV2.VariantID.make("high"), headers: {}, body: { reasoning_effort: "high" } }]
        }),
      )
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
                      catalogProvider: "source",
                      model: "Alias",
                      apiFormat: "openai_chat",
                      baseUrl: "https://relay.test/v1",
                      apiKey: "secret",
                    },
                  ],
                  providers: {
                    relay: {
                      request: { body: { model: "provider-body-model" } },
                      models: {
                        Alias: {
                          api: { id: "overlay-api-model" },
                          requestModelId: "overlay-request-model",
                          request: { body: { model: "model-body-model" } },
                          variants: [{ id: "high", body: { model: "variant-body-model" } }],
                        },
                      },
                    },
                  },
                }),
              }),
            ]),
        }),
      )
      const model = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), ModelV2.ID.make("Alias")))
      expect(model.limit).toEqual({ context: 123_456, output: 8_192 })
      expect(model.capabilities.input).toContain("image")
      expect(model.requestModelId).toBeUndefined()
      expect(model.thinking?.effortRouting).toBeUndefined()
      const resolved = yield* SessionRunnerModel.resolve(
        {
          model: { providerID: model.providerID, id: model.id, variant: ModelV2.VariantID.make("high") },
        } as SessionSchema.Info,
        model,
      )
      const prepared = yield* LLMClient.prepare<Record<string, unknown>>(
        LLM.request({ model: resolved, prompt: "Hello", ...SessionRunnerModel.runtimeOptions(resolved) }),
      )
      expect(prepared.body.model).toBe("Alias")
      expect(prepared.body.reasoning_effort).toBe("high")
    }),
  )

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
