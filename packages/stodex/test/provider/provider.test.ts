import { afterEach, expect, test } from "bun:test"
import { mkdir } from "fs/promises"
import path from "path"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Global } from "@stodex-ai/core/global"
import { disposeAllInstances, provideInstanceEffect, tmpdirScoped, TestInstance } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"

import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import type { ModelsDev } from "@stodex-ai/core/models-dev"

test("catalog models materialize on demand and public configuration stays isolated", () => {
  let reads = 0
  const models: ModelsDev.Provider["models"] = {
    probe: {
      id: "probe",
      name: "Probe",
      release_date: "2026-09-01",
      attachment: false,
      reasoning: false,
      tool_call: true,
      cost: { input: 1, output: 2 },
      limit: { context: 100_000, output: 10_000 },
      experimental: { modes: { fast: { cost: { input: 3, output: 4 }, provider: { body: { fast_mode: true } } } } },
    },
  }
  const provider = Provider.fromModelsDevProvider({
    id: "lazy-catalog",
    name: "Lazy catalog",
    env: ["LAZY_API_KEY"],
    get models() {
      reads++
      return models
    },
  })
  expect(provider.name).toBe("Lazy catalog")
  expect(Object.keys(provider)).toContain("models")
  expect(reads).toBe(0)
  expect(Object.keys(provider.models)).toEqual(["probe", "probe-fast"])
  expect(provider.models["probe-fast"].options).toEqual({ fastMode: true })
  expect(provider.models["probe-fast"].cost.input).toBe(3)
  const publicProvider = Provider.toPublicInfo(provider)
  publicProvider.models.probe.limit.context = 50_000
  delete publicProvider.models["probe-fast"]
  expect(provider.models.probe.limit.context).toBe(100_000)
  expect(provider.models.probe.contextInfo).toEqual({ source: "catalog" })
  expect(provider.models["probe-fast"]).toBeDefined()
  expect(reads).toBe(1)
  expect(structuredClone(provider)).toEqual(provider)
})

const originalEnv = new Map<string, string | undefined>()

const rememberEnv = (k: string) => {
  if (!originalEnv.has(k)) originalEnv.set(k, process.env[k])
}

const setProcessEnv = (k: string, v: string) =>
  Effect.sync(() => {
    rememberEnv(k)
    process.env[k] = v
  })

const set = (k: string, v: string) =>
  Effect.gen(function* () {
    rememberEnv(k)
    process.env[k] = v
    yield* Env.use.set(k, v)
  })

afterEach(async () => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  originalEnv.clear()
  await disposeAllInstances()
})

const providerLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([Provider.node, FSUtil.node, Env.node, Config.node, Auth.node, Plugin.node, RuntimeFlags.node]),
    [[RuntimeFlags.node, RuntimeFlags.layer(flags)]],
  )

const list = Provider.use.list()

const languageBaseURL = (language: unknown) => {
  const config = (language as { config: { baseURL?: string; url?: (input: { path: string }) => string } }).config
  return config.baseURL ?? config.url?.({ path: "" })
}
const languageAuthorization = (language: unknown) =>
  (
    language as {
      config: { headers: () => Record<string, string> | Promise<Record<string, string>> }
    }
  ).config.headers()

const it = testEffect(LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node, Config.node])))
const experimentalModels = testEffect(providerLayer({ enableExperimentalModels: true }))

for (const context of [undefined, 123_456]) {
  it.instance(
    `legacy context provenance marks generic limit ${context} without inventing capacity`,
    Effect.gen(function* () {
      const providers = yield* list
      const model = providers[ProviderV2.ID.make("context-source")].models.probe
      expect(model.limit.context).toBe(context ?? 0)
      expect(model.contextInfo).toEqual({ source: context === undefined ? "fallback" : "config" })
    }),
    {
      config: {
        provider: {
          "context-source": {
            npm: "@ai-sdk/openai-compatible",
            api: "http://127.0.0.1:1/v1",
            options: { apiKey: "context-fixture-key" },
            models: {
              probe: { name: "Probe", ...(context === undefined ? {} : { limit: { context, output: 4096 } }) },
            },
          },
        },
      },
    },
  )
}

for (const name of ["constructor", "__proto__"]) {
  it.instance(`rejects an unregistered literal provider name: ${name}`, () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      expect(yield* provider.getProvider(ProviderV2.ID.make(name))).toBeUndefined()
      const error = yield* provider.getModel(ProviderV2.ID.make(name), ModelV2.ID.make("test")).pipe(Effect.flip)
      expect(error._tag).toBe("ProviderModelNotFoundError")
    }),
  )

  it.instance(
    `loads a configured literal provider and model name: ${name}`,
    () =>
      Effect.gen(function* () {
        const config = yield* Config.Service
        const configured = yield* config.get()
        expect(Object.hasOwn(configured.provider ?? {}, name)).toBe(true)
        expect(Object.hasOwn(configured.provider?.[name]?.models ?? {}, name)).toBe(true)
        const provider = yield* Provider.Service
        const model = yield* provider.getModel(ProviderV2.ID.make(name), ModelV2.ID.make(name))
        expect(model.id).toBe(ModelV2.ID.make(name))
        expect(model.providerID).toBe(ProviderV2.ID.make(name))
        const language = yield* provider.getLanguage(model)
        expect(language.modelId).toBe(name)
      }),
    {
      config: {
        provider: {
          [name]: {
            name: "Literal provider",
            npm: "@ai-sdk/openai-compatible",
            env: [],
            models: { [name]: { name: "Literal model" } },
            options: { apiKey: "fixture-key", baseURL: "http://127.0.0.1:1/v1" },
          },
        },
      },
    },
  )
}

test("catalog preserves literal prototype model names", () => {
  const provider = Provider.fromModelsDevProvider({
    id: "literal-catalog",
    name: "Literal catalog",
    env: [],
    models: Object.fromEntries(
      ["constructor", "__proto__"].map((id) => [
        id,
        {
          id,
          name: id,
          release_date: "2026-01-01",
          attachment: false,
          reasoning: false,
          tool_call: true,
          limit: { context: 1000, output: 100 },
        },
      ]),
    ),
  })
  expect(Object.keys(provider.models)).toEqual(["constructor", "__proto__"])
  expect(Provider.toPublicInfo(provider).models["__proto__"].id).toBe(ModelV2.ID.make("__proto__"))
})

it.instance(
  "configured empty effort list stays empty",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("relay")].models["gpt-5.5"].variants).toEqual({})
  }),
  {
    config: {
      models: [
        {
          providerName: "Relay",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "fixture-key",
          effort: [],
        },
      ],
    },
  },
)

it.instance(
  "Snowflake API token transforms SSE roles across network chunks",
  Effect.gen(function* () {
    const providers = yield* list
    const options = providers[ProviderV2.ID.make("snowflake-cortex")].options
    const release = Promise.withResolvers<void>()
    const requests: string[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requests.push(await request.text())
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"ro'))
              await release.promise
              controller.enqueue(new TextEncoder().encode('le":"","content":"你好"}}]}\r\n\r\ndata: [DONE]'))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        release.resolve()
        server.stop(true)
      }),
    )
    const response = yield* Effect.promise(() =>
      (options.fetch as typeof fetch)(server.url, {
        method: "POST",
        body: JSON.stringify({ max_tokens: 32 }),
      }),
    )
    release.resolve()
    expect(yield* Effect.promise(() => response.text())).toBe(
      'data: {"choices":[{"delta":{"role":"assistant","content":"你好"}}]}\r\n\r\ndata: [DONE]',
    )
    expect(requests.map((body) => JSON.parse(body))).toEqual([{ max_completion_tokens: 32 }])
  }),
  {
    config: {
      provider: {
        "snowflake-cortex": {
          name: "Snowflake",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { test: { name: "Test" } },
          options: { account: "local-test", token: "fixture-token" },
        },
      },
    },
  },
  60_000,
)

const alphaProviderConfig = {
  provider: {
    "custom-provider": {
      name: "Custom Provider",
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.custom.com/v1",
      models: {
        "active-model": {
          name: "Active Model",
        },
        "alpha-model": {
          name: "Alpha Model",
          status: "alpha" as const,
        },
      },
      options: {
        apiKey: "custom-key",
      },
    },
  },
}

const anthropicProviderConfig = {
  name: "Anthropic",
  npm: "@ai-sdk/anthropic",
  env: ["ANTHROPIC_API_KEY"],
  models: {
    "claude-sonnet-4-20250514": {
      name: "Claude Sonnet 4",
      family: "claude-sonnet",
      release_date: "2025-05-14",
      reasoning: true,
      attachment: true,
      tool_call: true,
      limit: { context: 200_000, output: 64_000 },
    },
    "claude-opus-4-20250514": {
      name: "Claude Opus 4",
      family: "claude-opus",
      release_date: "2025-05-14",
      reasoning: true,
      attachment: true,
      tool_call: true,
      limit: { context: 200_000, output: 32_000 },
    },
    "claude-haiku-4-5": {
      name: "Claude Haiku 4.5",
      family: "claude-haiku",
      release_date: "2025-10-15",
      reasoning: true,
      tool_call: true,
      cost: { input: 1, output: 5 },
      limit: { context: 200_000, output: 16_000 },
    },
  },
}

const openaiProviderConfig = {
  name: "OpenAI",
  npm: "@ai-sdk/openai",
  env: ["OPENAI_API_KEY"],
  models: {
    "gpt-5": {
      name: "GPT-5",
      family: "gpt",
      release_date: "2025-08-07",
      reasoning: true,
      tool_call: true,
      limit: { context: 400_000, output: 128_000 },
    },
  },
}

const nvidiaProviderConfig = {
  name: "NVIDIA",
  npm: "@ai-sdk/openai-compatible",
  api: "https://integrate.api.nvidia.com/v1",
  models: { "nvidia-model": { name: "NVIDIA Model" } },
}

it.instance(
  "does not load Stodex Zen when stodex.json has no provider entries",
  () =>
    Effect.gen(function* () {
      const providers = yield* list
      expect(providers).toEqual({})
    }),
  15_000,
)

it.instance(
  "saved Zen credentials and an explicit allowlist cannot restore the removed provider",
  Effect.gen(function* () {
    yield* setProcessEnv("STODEX_API_KEY", "saved-zen-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.stodex]).toBeUndefined()
    expect(providers[ProviderV2.ID.make("openai")]).toBeDefined()
    const error = yield* Provider.use.getModel(ProviderV2.ID.stodex, ModelV2.ID.make("free-model")).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.ModelNotFoundError)
    expect((yield* Provider.use.defaultModel()).providerID).toBe(ProviderV2.ID.make("openai"))
  }),
  {
    config: {
      enabled_providers: ["opencode", "openai"],
      provider: {
        opencode: { options: { apiKey: "saved-zen-key" }, models: { "free-model": { name: "Free model" } } },
        openai: openaiProviderConfig,
      },
    },
  },
)

it.instance(
  "configured effort filters and orders generated variants",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("relay")].models["gpt-5.5"]
    expect(Object.keys(model.variants ?? {})).toEqual(["xhigh", "low", "high"])
    expect(model.variants?.xhigh).toEqual({
      reasoningEffort: "xhigh",
      reasoningSummary: "auto",
      include: ["reasoning.encrypted_content"],
    })
  }),
  {
    config: {
      models: [
        {
          providerName: "Relay",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "test-key",
          effort: ["xhigh", "low", "high"],
        },
      ],
    },
  },
  15_000,
)

it.instance(
  "environment variables alone do not load providers",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeUndefined()
  }),
  undefined,
  15_000,
)

it.instance(
  "provider config inherits models and limits from the online catalog",
  Effect.gen(function* () {
    const providers = yield* list
    const provider = providers[ProviderV2.ID.anthropic]
    expect(provider.options.apiKey).toBe("config-api-key")
    expect(provider.models["claude-sonnet-4-6"].capabilities.reasoning).toBe(true)
    expect(provider.models["claude-sonnet-4-6"].limit).toEqual({ context: 1_000_000, output: 64_000 })
    expect(provider.models["claude-sonnet-4-6"].contextInfo).toEqual({ source: "catalog" })
    expect(Object.keys(provider.models["claude-sonnet-4-6"].variants ?? {})).toEqual(["low", "medium", "high", "max"])
  }),
  { config: { provider: { anthropic: { options: { apiKey: "config-api-key" } } } } },
)

it.instance(
  "multiple model APIs materialize the same online model independently",
  Effect.gen(function* () {
    const providers = yield* list
    const codemao = providers[ProviderV2.ID.make("codemao")]
    const rightcode = providers[ProviderV2.ID.make("rightcode")]
    const chatrelay = providers[ProviderV2.ID.make("chatrelay")]
    const codemaoModel = codemao.models["gpt-5.5"]
    const rightcodeModel = rightcode.models["gpt-5.5"]
    const chatModel = chatrelay.models["gpt-5.5"]

    expect(Object.keys(codemao.models)).toEqual(["gpt-5.5"])
    expect(Object.keys(rightcode.models)).toEqual(["gpt-5.5"])
    expect(Object.keys(chatrelay.models)).toEqual(["gpt-5.5"])
    expect(codemaoModel.options).toMatchObject({
      baseURL: "https://codemao.test/v1",
      apiKey: "codemao-key",
      setCacheKey: true,
    })
    expect(rightcodeModel.options).toMatchObject({
      baseURL: "https://rightcode.test/v1",
      apiKey: "rightcode-key",
      setCacheKey: true,
    })
    expect(chatModel.options).toMatchObject({ baseURL: "https://chat.test/v1", apiKey: "chat-key" })
    expect(chatModel.options.setCacheKey).toBeUndefined()
    expect(codemaoModel.providerID).toBe(ProviderV2.ID.make("codemao"))
    expect(rightcodeModel.providerID).toBe(ProviderV2.ID.make("rightcode"))
    expect(codemaoModel.api.npm).toBe("@ai-sdk/openai")
    expect(rightcodeModel.api.npm).toBe("@ai-sdk/openai")
    expect(codemaoModel.limit.context).toBe(200_000)
    expect(codemaoModel.contextInfo).toEqual({ source: "config" })
    expect(codemaoModel.autoCompactTokens).toBe(160_000)
    expect(rightcodeModel.limit.context).toBeGreaterThan(0)
    expect(rightcodeModel.contextInfo).toEqual({ source: "catalog" })
    expect(rightcodeModel.autoCompactTokens).toBeUndefined()
    expect(rightcodeModel.variants).toEqual(codemaoModel.variants)
    const provider = yield* Provider.Service
    const codemaoLanguage = yield* provider.getLanguage(codemaoModel)
    const rightcodeLanguage = yield* provider.getLanguage(rightcodeModel)
    expect(languageBaseURL(codemaoLanguage)).toBe("https://codemao.test/v1")
    expect(languageBaseURL(rightcodeLanguage)).toBe("https://rightcode.test/v1")
    expect((yield* Effect.promise(() => Promise.resolve(languageAuthorization(codemaoLanguage)))).authorization).toBe(
      "Bearer codemao-key",
    )
    expect((yield* Effect.promise(() => Promise.resolve(languageAuthorization(rightcodeLanguage)))).authorization).toBe(
      "Bearer rightcode-key",
    )
  }),
  {
    config: {
      models: [
        {
          providerName: "CodeMao",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://codemao.test/v1",
          apiKey: "codemao-key",
          contextWindow: 200_000,
          autoCompactTokens: 160_000,
        },
        {
          providerName: "RightCode",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://rightcode.test/v1",
          apiKey: "rightcode-key",
        },
        {
          providerName: "ChatRelay",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_chat",
          baseUrl: "https://chat.test/v1",
          apiKey: "chat-key",
        },
      ],
    },
  },
  15_000,
)

for (const restriction of ["none", "disabled", "blacklist", "whitelist"] as const) {
  it.instance(
    `explicit deprecated model APIs respect ${restriction} restrictions`,
    Effect.gen(function* () {
      const providers = yield* list
      const model = providers[ProviderV2.ID.make("relay")]?.models["zai-org/GLM-4.5"]
      if (restriction !== "none") {
        expect(model).toBeUndefined()
        return
      }
      expect(model?.status).toBe("deprecated")
      expect(model?.api.url).toBe("https://relay.test/v1")
      expect(providers[ProviderV2.ID.make("deepinfra")]?.models["zai-org/GLM-4.5"]).toBeUndefined()
    }),
    {
      config: {
        models: [
          {
            providerName: "Relay",
            catalogProvider: "deepinfra",
            model: "zai-org/GLM-4.5",
            apiFormat: "openai_chat",
            baseUrl: "https://relay.test/v1",
            apiKey: "test-key",
          },
        ],
        disabled_providers: restriction === "disabled" ? ["relay"] : [],
        provider: {
          deepinfra: { options: { apiKey: "test-key" } },
          relay: {
            ...(restriction === "blacklist" ? { blacklist: ["zai-org/GLM-4.5"] } : {}),
            ...(restriction === "whitelist" ? { whitelist: ["another-model"] } : {}),
          },
        },
      },
    },
    15_000,
  )
}

it.instance(
  "model API catalog lookup preserves unlisted names without fuzzy matching",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("relay")]?.models["GPT-5.5"]
    expect(model?.api.id).toBe("GPT-5.5")
    expect(model?.name).toBe("GPT-5.5")
    expect(model?.limit).toMatchObject({ context: 65_536, output: 4_096 })
    expect(model?.contextInfo).toEqual({ source: "fallback" })
    expect(model?.variants).toEqual({})
    expect(providers[ProviderV2.ID.stodex]).toBeUndefined()
  }),
  {
    config: {
      models: [
        {
          providerName: "Relay",
          catalogProvider: "openai",
          model: "GPT-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://relay.test/v1",
          apiKey: "relay-key",
        },
      ],
    },
  },
  15_000,
)

for (const format of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
  it.instance(
    `unlisted ${format} APIs retain explicit efforts without name-based defaults`,
    Effect.gen(function* () {
      const providers = yield* list
      const model = providers[ProviderV2.ID.make("relay")].models["vendor/gpt-5.5-custom"]
      expect(model.api.id).toBe("vendor/gpt-5.5-custom")
      expect(model.limit).toMatchObject({ context: 80_000, output: 4_096 })
      expect(model.autoCompactTokens).toBe(50_000)
      expect(Object.keys(model.variants ?? {})).toEqual(["max", "low", "none"])
      expect(model.variants?.max).toEqual(
        format === "anthropic_messages" ? { effort: "max" } : { reasoningEffort: "max" },
      )
      expect(model.options).toMatchObject({
        baseURL: "https://relay.test/v1",
        apiKey: "relay-key",
        ...(format === "anthropic_messages" ? { effort: "max" } : { reasoningEffort: "max" }),
      })
      expect(ProviderTransform.options({ model, sessionID: "test" })).toEqual(
        format === "openai_responses" ? { store: false } : {},
      )
      const provider = yield* Provider.Service
      const language = yield* provider.getLanguage(model)
      expect(language.modelId).toBe("vendor/gpt-5.5-custom")
    }),
    {
      config: {
        models: [
          {
            providerName: "Relay",
            catalogProvider: "missing-provider",
            model: " vendor/gpt-5.5-custom ",
            apiFormat: format,
            baseUrl: "https://relay.test/v1",
            apiKey: "relay-key",
            effort: ["max", "low", "none"],
            contextWindow: 80_000,
            autoCompactTokens: 50_000,
          },
        ],
      },
    },
    15_000,
  )
}

it.instance(
  "later duplicate model API entries replace earlier Ally identities",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("relay")].models["gpt-5.5"]
    expect(model.options).toMatchObject({ baseURL: "https://second.test/v1", apiKey: "second-key" })
  }),
  {
    config: {
      models: [
        {
          providerName: "Relay",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://first.test/v1",
          apiKey: "first-key",
        },
        {
          providerName: "relay",
          catalogProvider: "openai",
          model: "gpt-5.5",
          apiFormat: "openai_responses",
          baseUrl: "https://second.test/v1",
          apiKey: "second-key",
        },
      ],
    },
  },
  15_000,
)

it.instance(
  "disabled_providers excludes provider",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeUndefined()
  }),
  { config: { disabled_providers: ["anthropic"], provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "enabled_providers restricts to only listed providers",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    yield* setProcessEnv("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
  {
    config: {
      enabled_providers: ["anthropic"],
      provider: { anthropic: anthropicProviderConfig, openai: openaiProviderConfig },
    },
  },
)

it.instance(
  "model whitelist filters models for provider",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).toContain("claude-sonnet-4-20250514")
    expect(models.length).toBe(1)
  }),
  {
    config: {
      provider: {
        anthropic: { ...anthropicProviderConfig, whitelist: ["claude-sonnet-4-20250514"] },
      },
    },
  },
)

it.instance(
  "model blacklist excludes specific models",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).not.toContain("claude-sonnet-4-20250514")
  }),
  {
    config: {
      provider: {
        anthropic: { ...anthropicProviderConfig, blacklist: ["claude-sonnet-4-20250514"] },
      },
    },
  },
)

it.instance(
  "custom model alias via config",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].models["my-alias"]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].models["my-alias"].name).toBe("My Custom Alias")
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "my-alias": { id: "claude-sonnet-4-20250514", name: "My Custom Alias" },
          },
        },
      },
    },
  },
)

it.instance(
  "custom provider with npm package",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].name).toBe("Custom Provider")
    expect(providers[ProviderV2.ID.make("custom-provider")].models["custom-model"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "custom-provider": {
          name: "Custom Provider",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.custom.com/v1",
          env: ["CUSTOM_API_KEY"],
          models: {
            "custom-model": {
              name: "Custom Model",
              tool_call: true,
              limit: { context: 128000, output: 4096 },
            },
          },
          options: { apiKey: "custom-key" },
        },
      },
    },
  },
)

it.instance(
  "filters alpha provider models by default",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")].models["active-model"]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].models["alpha-model"]).toBeUndefined()
  }),
  { config: alphaProviderConfig },
)

experimentalModels.instance(
  "includes alpha provider models when experimental models are enabled",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")].models["active-model"]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].models["alpha-model"]).toBeDefined()
  }),
  { config: alphaProviderConfig },
)

it.instance(
  "custom DeepSeek openai-compatible model defaults interleaved reasoning field",
  Effect.gen(function* () {
    const providers = yield* list
    const provider = providers[ProviderV2.ID.make("custom-provider")]
    expect(provider.models["deepseek-r1"].capabilities.interleaved).toEqual({ field: "reasoning_content" })
    expect(provider.models["deepseek-details"].capabilities.interleaved).toEqual({ field: "reasoning_details" })
    expect(provider.models["custom-model"].capabilities.interleaved).toBe(false)
    expect(
      providers[ProviderV2.ID.make("custom-anthropic-provider")].models["deepseek-r1"].capabilities.interleaved,
    ).toBe(false)
  }),
  {
    config: {
      provider: {
        "custom-provider": {
          name: "Custom Provider",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.custom.com/v1",
          models: {
            "deepseek-r1": { name: "DeepSeek R1" },
            "deepseek-details": { name: "DeepSeek Details", interleaved: { field: "reasoning_details" } },
            "custom-model": { name: "Custom Model" },
          },
          options: { apiKey: "custom-key" },
        },
        "custom-anthropic-provider": {
          name: "Custom Anthropic Provider",
          npm: "@ai-sdk/anthropic",
          api: "https://api.custom.com/v1",
          models: { "deepseek-r1": { name: "DeepSeek R1" } },
          options: { apiKey: "custom-key" },
        },
      },
    },
  },
)

it.instance(
  "env variable takes precedence, config merges options",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "env-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    // Config options should be merged
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(60000)
    expect(providers[ProviderV2.ID.anthropic].options.headerTimeout).toBe(10000)
    expect(providers[ProviderV2.ID.anthropic].options.chunkTimeout).toBe(15000)
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          options: { timeout: 60000, headerTimeout: 10000, chunkTimeout: 15000 },
        },
      },
    },
  },
)

it.instance(
  "getModel returns model for a configured provider/model",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-20250514"))
    expect(model).toBeDefined()
    expect(String(model.providerID)).toBe("anthropic")
    expect(String(model.id)).toBe("claude-sonnet-4-20250514")
    const language = yield* provider.getLanguage(model)
    expect(language).toBeDefined()
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance("getModel throws ModelNotFoundError for invalid model", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const exit = yield* Provider.use
      .getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("nonexistent-model"))
      .pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
  }),
)

it.instance("getModel throws ModelNotFoundError for invalid provider", () =>
  Effect.gen(function* () {
    const exit = yield* Provider.use
      .getModel(ProviderV2.ID.make("nonexistent-provider"), ModelV2.ID.make("some-model"))
      .pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
  }),
)

// Pure synchronous unit tests — no Effect runtime needed.

test("parseModel correctly parses provider/model string", () => {
  const result = Provider.parseModel("anthropic/claude-sonnet-4")
  expect(String(result.providerID)).toBe("anthropic")
  expect(String(result.modelID)).toBe("claude-sonnet-4")
})

test("parseModel handles model IDs with slashes", () => {
  const result = Provider.parseModel("openrouter/anthropic/claude-3-opus")
  expect(String(result.providerID)).toBe("openrouter")
  expect(String(result.modelID)).toBe("anthropic/claude-3-opus")
})

it.instance("defaultModel requires a configured provider instead of falling back to Zen", () =>
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use.defaultModel().pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.NoProvidersError)
  }),
)

it.instance(
  "defaultModel respects config model setting",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.defaultModel()
    expect(String(model.providerID)).toBe("anthropic")
    expect(String(model.modelID)).toBe("claude-sonnet-4-20250514")
  }),
  {
    config: {
      model: "anthropic/claude-sonnet-4-20250514",
      provider: { anthropic: anthropicProviderConfig },
    },
  },
)

it.instance(
  "defaultModel does not restore Zen with an empty provider config",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use.defaultModel().pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.NoProvidersError)
  }),
  { config: { provider: {} } },
)

it.instance(
  "defaultModel returns a typed error when config excludes every provider",
  Effect.gen(function* () {
    const error = yield* Provider.use.defaultModel().pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.NoProvidersError)
    expect(error._tag).toBe("ProviderNoProvidersError")
  }),
  { config: { enabled_providers: [] } },
)

it.instance(
  "provider with baseURL from config",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-openai")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-openai")].options.baseURL).toBe("https://custom.openai.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-openai": {
          name: "Custom OpenAI",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "gpt-4": { name: "GPT-4", tool_call: true, limit: { context: 128000, output: 4096 } } },
          options: { apiKey: "test-key", baseURL: "https://custom.openai.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model cost defaults to zero when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.cost.input).toBe(0)
    expect(model.cost.output).toBe(0)
    expect(model.cost.cache.read).toBe(0)
    expect(model.cost.cache.write).toBe(0)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "test-model": { name: "Test Model", tool_call: true, limit: { context: 128000, output: 4096 } } },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "model options are merged from existing model",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.options.customOption).toBe("custom-value")
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          options: { apiKey: "test-api-key" },
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              options: { customOption: "custom-value" },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "provider removed when all models filtered out",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeUndefined()
  }),
  { config: { provider: { anthropic: { options: { apiKey: "test-api-key" }, whitelist: ["nonexistent-model"] } } } },
)

it.instance(
  "closest finds a configured model by partial match",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["sonnet-4"])
    expect(result).toBeDefined()
    expect(String(result?.providerID)).toBe("anthropic")
    expect(String(result?.modelID)).toContain("sonnet-4")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance("closest returns undefined for nonexistent provider", () =>
  Effect.gen(function* () {
    const result = yield* Provider.use.closest(ProviderV2.ID.make("nonexistent"), ["model"])
    expect(result).toBeUndefined()
  }),
)

it.instance(
  "getModel uses realIdByKey for aliased models",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic].models["my-sonnet"]).toBeDefined()

    const model = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("my-sonnet"))
    expect(model).toBeDefined()
    expect(String(model.id)).toBe("my-sonnet")
    expect(model.name).toBe("My Sonnet Alias")
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "my-sonnet": { id: "claude-sonnet-4-20250514", name: "My Sonnet Alias" },
          },
        },
      },
    },
  },
)

it.instance(
  "provider api field sets model api.url",
  Effect.gen(function* () {
    const providers = yield* list
    // api field is stored on model.api.url, used by getSDK to set baseURL
    expect(providers[ProviderV2.ID.make("custom-api")].models["model-1"].api.url).toBe("https://api.example.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-api": {
          name: "Custom API",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.example.com/v1",
          env: [],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "explicit baseURL overrides api field",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-api")].options.baseURL).toBe("https://custom.override.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-api": {
          name: "Custom API",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.example.com/v1",
          env: [],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test-key", baseURL: "https://custom.override.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "configured model preserves explicitly declared properties",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.name).toBe("Custom Name for Sonnet")
    expect(model.capabilities.toolcall).toBe(true)
    expect(model.capabilities.attachment).toBe(true)
    expect(model.limit.context).toBeGreaterThan(0)
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              name: "Custom Name for Sonnet",
            },
          },
        },
      },
    },
  },
)

it.instance(
  "disabled_providers prevents loading even with env var",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
  { config: { disabled_providers: ["openai"], provider: { openai: openaiProviderConfig } } },
)

it.instance(
  "enabled_providers with empty array allows no providers",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(Object.keys(providers).length).toBe(0)
  }),
  {
    config: {
      enabled_providers: [],
      provider: { anthropic: anthropicProviderConfig, openai: openaiProviderConfig },
    },
  },
)

it.instance(
  "whitelist and blacklist can be combined",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).toContain("claude-sonnet-4-20250514")
    expect(models).not.toContain("claude-opus-4-20250514")
    expect(models.length).toBe(1)
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          whitelist: ["claude-sonnet-4-20250514", "claude-opus-4-20250514"],
          blacklist: ["claude-opus-4-20250514"],
        },
      },
    },
  },
)

it.instance(
  "model modalities default correctly",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.capabilities.input.text).toBe(true)
    expect(model.capabilities.output.text).toBe(true)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "test-model": { name: "Test Model", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model with custom cost values",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.cost.input).toBe(5)
    expect(model.cost.output).toBe(15)
    expect(model.cost.cache.read).toBe(2.5)
    expect(model.cost.cache.write).toBe(7.5)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            "test-model": {
              name: "Test Model",
              tool_call: true,
              limit: { context: 8000, output: 2000 },
              cost: { input: 5, output: 15, cache_read: 2.5, cache_write: 7.5 },
            },
          },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel returns an explicitly configured small model",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeDefined()
    expect(model?.id).toContain("haiku")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "getSmallModel decodes plugin thinking budgets from the SDK JSON representation",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("plugin-model"))
    expect(model?.thinking?.effortBudgets).toEqual({ low: 512, high: Infinity, max: -Infinity, unset: NaN })
    expect(model?.thinking?.defaultLevel).toBe("low")
  }),
  {
    config: {
      provider: {
        "test-provider": {
          npm: "@ai-sdk/openai-compatible",
          models: { "plugin-model": { name: "Plugin model" } },
          options: { apiKey: "test-key" },
        },
      },
    },
    init: (directory) =>
      Effect.promise(async () => {
        const configDirectory = path.join(directory, ".stodex")
        await mkdir(path.join(configDirectory, "plugin"), { recursive: true })
        await markPluginDependenciesReady(configDirectory)
        await markPluginDependenciesReady(Global.Path.config)
        await Bun.write(
          path.join(configDirectory, "plugin", "small-model.ts"),
          `
export default {
  id: "test.small-model",
  server: async () => ({
    "experimental.provider.small_model": async ({ provider }, output) => {
      output.model = {
        ...provider.models["plugin-model"],
        thinking: {
          mode: "budget",
          efforts: ["low", "high", "max"],
          defaultLevel: "low",
          effortBudgets: { low: 512, high: "Infinity", max: "-Infinity", unset: "NaN" },
        },
      }
    },
  }),
}
`,
        )
      }),
  },
)

it.instance(
  "getSmallModel prefers a configured Gemini model for Google Vertex",
  Effect.gen(function* () {
    yield* set("GOOGLE_VERTEX_PROJECT", "test-project")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.googleVertex)
    expect(model).toBeDefined()
    expect(model?.id).toContain("gemini")
  }),
  {
    config: {
      provider: {
        "google-vertex": {
          npm: "@ai-sdk/google-vertex",
          models: {
            "gemini-2.5-flash": {
              family: "gemini-flash",
              release_date: "2025-06-17",
              cost: { input: 0.3, output: 2.5 },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel selects the latest model in the preferred family",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("new-flash"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "old-flash": { family: "gemini-flash", release_date: "2025-01-01" },
            "new-flash": { family: "gemini-flash", release_date: "2026-01-01" },
            "newer-haiku": { family: "claude-haiku", release_date: "2026-06-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel matches exact model families",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("claude-haiku"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "glm-flash": { family: "glm-flash", release_date: "2026-06-01" },
            "claude-haiku": { family: "claude-haiku", release_date: "2026-01-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel ignores model IDs without family metadata",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "gpt-5-nano": { release_date: "2026-01-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance("getSmallModel skips inferred models for Azure", () =>
  Effect.gen(function* () {
    yield* set("AZURE_RESOURCE_NAME", "test-resource")
    yield* set("AZURE_API_KEY", "test-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.azure)
    expect(model).toBeUndefined()
  }),
)

it.instance("getSmallModel skips inferred models for Azure Cognitive Services", () =>
  Effect.gen(function* () {
    yield* set("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME", "test-resource")
    yield* set("AZURE_COGNITIVE_SERVICES_API_KEY", "test-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("azure-cognitive-services"))
    expect(model).toBeUndefined()
  }),
)

it.instance(
  "getSmallModel respects config small_model override",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeDefined()
    expect(String(model?.providerID)).toBe("anthropic")
    expect(String(model?.id)).toBe("claude-sonnet-4-20250514")
  }),
  {
    config: {
      small_model: "anthropic/claude-sonnet-4-20250514",
      provider: { anthropic: anthropicProviderConfig },
    },
  },
)

it.instance(
  "getSmallModel ignores invalid config small_model",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeUndefined()
  }),
  { config: { small_model: "anthropic/not-a-real-model" } },
)

test("provider.sort prioritizes preferred models", () => {
  const models = [
    { id: "random-model", name: "Random" },
    { id: "claude-sonnet-4-latest", name: "Claude Sonnet 4" },
    { id: "gpt-5-turbo", name: "GPT-5 Turbo" },
    { id: "other-model", name: "Other" },
  ] as any[]

  const sorted = Provider.sort(models)
  expect(sorted[0].id).toContain("sonnet-4")
  expect(sorted[0].id).toContain("latest")
  expect(sorted[sorted.length - 1].id).not.toContain("gpt-5")
  expect(sorted[sorted.length - 1].id).not.toContain("sonnet-4")
})

it.instance(
  "multiple providers can be configured simultaneously",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-anthropic-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(30000)
    expect(providers[ProviderV2.ID.openai].options.timeout).toBe(60000)
  }),
  {
    config: {
      provider: {
        anthropic: { ...anthropicProviderConfig, options: { timeout: 30000 } },
        openai: { ...openaiProviderConfig, options: { timeout: 60000 } },
      },
    },
  },
)

it.instance(
  "provider with custom npm package",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("local-llm")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("local-llm")].models["llama-3"].api.npm).toBe("@ai-sdk/openai-compatible")
    expect(providers[ProviderV2.ID.make("local-llm")].options.baseURL).toBe("http://localhost:11434/v1")
  }),
  {
    config: {
      provider: {
        "local-llm": {
          name: "Local LLM",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "llama-3": { name: "Llama 3", tool_call: true, limit: { context: 8192, output: 2048 } } },
          options: { apiKey: "not-needed", baseURL: "http://localhost:11434/v1" },
        },
      },
    },
  },
)

// Edge cases for model configuration

it.instance(
  "model alias name defaults to alias key when id differs",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic].models["sonnet"].name).toBe("sonnet")
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { sonnet: { id: "claude-sonnet-4-20250514" } },
        },
      },
    },
  },
)

it.instance(
  "provider with multiple env var options only includes apiKey when single env",
  Effect.gen(function* () {
    yield* set("MULTI_ENV_KEY_1", "test-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("multi-env")]).toBeDefined()
    // When multiple env options exist, key should NOT be auto-set
    expect(providers[ProviderV2.ID.make("multi-env")].key).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "multi-env": {
          name: "Multi Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["MULTI_ENV_KEY_1", "MULTI_ENV_KEY_2"],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { baseURL: "https://api.example.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "provider with single env var includes apiKey automatically",
  Effect.gen(function* () {
    yield* set("SINGLE_ENV_KEY", "my-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("single-env")]).toBeDefined()
    // Single env option should auto-set key
    expect(providers[ProviderV2.ID.make("single-env")].key).toBe("my-api-key")
  }),
  {
    config: {
      provider: {
        "single-env": {
          name: "Single Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["SINGLE_ENV_KEY"],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { baseURL: "https://api.example.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model cost overrides existing cost values",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.cost.input).toBe(999)
    expect(model.cost.output).toBe(888)
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { "claude-sonnet-4-20250514": { cost: { input: 999, output: 888 } } },
        },
      },
    },
  },
)

it.instance(
  "completely new provider not in database can be configured",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("brand-new-provider")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("brand-new-provider")].name).toBe("Brand New")
    const model = providers[ProviderV2.ID.make("brand-new-provider")].models["new-model"]
    expect(model.capabilities.reasoning).toBe(true)
    expect(model.capabilities.attachment).toBe(true)
    expect(model.capabilities.input.image).toBe(true)
  }),
  {
    config: {
      provider: {
        "brand-new-provider": {
          name: "Brand New",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          api: "https://new-api.com/v1",
          models: {
            "new-model": {
              name: "New Model",
              tool_call: true,
              reasoning: true,
              attachment: true,
              temperature: true,
              limit: { context: 32000, output: 8000 },
              modalities: { input: ["text", "image"], output: ["text"] },
            },
          },
          options: { apiKey: "new-key" },
        },
      },
    },
  },
)

it.instance(
  "disabled_providers and enabled_providers interaction",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-anthropic")
    yield* set("OPENAI_API_KEY", "test-openai")
    yield* set("GOOGLE_GENERATIVE_AI_API_KEY", "test-google")
    const providers = yield* list
    // anthropic: in enabled, not in disabled = allowed
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    // openai: in enabled, but also in disabled = NOT allowed
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
    // google: not in enabled = NOT allowed (even though not disabled)
    expect(providers[ProviderV2.ID.google]).toBeUndefined()
  }),
  {
    // enabled_providers takes precedence — only these are considered
    // Then disabled_providers filters from the enabled set
    config: {
      enabled_providers: ["anthropic", "openai"],
      disabled_providers: ["openai"],
      provider: {
        anthropic: anthropicProviderConfig,
        openai: openaiProviderConfig,
        google: {
          npm: "@ai-sdk/google",
          models: { "gemini-2.5-pro": { name: "Gemini 2.5 Pro" } },
        },
      },
    },
  },
)

it.instance(
  "model with tool_call false",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("no-tools")].models["basic-model"].capabilities.toolcall).toBe(false)
  }),
  {
    config: {
      provider: {
        "no-tools": {
          name: "No Tools Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "basic-model": { name: "Basic Model", tool_call: false, limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model defaults tool_call to true when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("default-tools")].models["model"].capabilities.toolcall).toBe(true)
  }),
  {
    config: {
      provider: {
        "default-tools": {
          name: "Default Tools Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model headers are preserved",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("headers-provider")].models["model"]
    expect(model.headers).toEqual({
      "X-Custom-Header": "custom-value",
      Authorization: "Bearer special-token",
    })
  }),
  {
    config: {
      provider: {
        "headers-provider": {
          name: "Headers Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            model: {
              name: "Model",
              tool_call: true,
              limit: { context: 4000, output: 1000 },
              headers: { "X-Custom-Header": "custom-value", Authorization: "Bearer special-token" },
            },
          },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "provider env fallback - second env var used if first missing",
  Effect.gen(function* () {
    // Only set fallback, not primary
    yield* set("FALLBACK_KEY", "fallback-api-key")
    const providers = yield* list
    // Provider should load because fallback env var is set
    expect(providers[ProviderV2.ID.make("fallback-env")]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "fallback-env": {
          name: "Fallback Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["PRIMARY_KEY", "FALLBACK_KEY"],
          models: { model: { name: "Model", tool_call: true, limit: { context: 4000, output: 1000 } } },
          options: { baseURL: "https://api.example.com" },
        },
      },
    },
  },
)

it.instance(
  "getModel returns consistent configured results",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model1 = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-20250514"))
    const model2 = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-20250514"))
    expect(model1.providerID).toEqual(model2.providerID)
    expect(model1.id).toEqual(model2.id)
    expect(model1).toEqual(model2)
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "provider name defaults to id when not in database",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("my-custom-id")].name).toBe("my-custom-id")
  }),
  {
    config: {
      provider: {
        "my-custom-id": {
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", tool_call: true, limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "ModelNotFoundError includes configured model suggestions for typos",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use
      .getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonet-4"))
      .pipe(Effect.flip)
    expect(error.suggestions).toBeDefined()
    expect((error.suggestions ?? []).length).toBeGreaterThan(0)
    expect(error.message).toContain("Model not found: anthropic/claude-sonet-4")
    expect(error.message).toContain("Did you mean:")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "ModelNotFoundError includes configured provider suggestions",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use
      .getModel(ProviderV2.ID.make("antropic"), ModelV2.ID.make("claude-sonnet-4"))
      .pipe(Effect.flip)
    expect(error.suggestions).toBeDefined()
    expect(error.suggestions).toContain("anthropic")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance("getProvider returns undefined for nonexistent provider", () =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service.use((svc) => svc.getProvider(ProviderV2.ID.make("nonexistent")))
    expect(provider).toBeUndefined()
  }),
)

it.instance(
  "getProvider returns configured provider info",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const provider = yield* Provider.use.getProvider(ProviderV2.ID.anthropic)
    expect(provider).toBeDefined()
    expect(String(provider?.id)).toBe("anthropic")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance("closest returns undefined when no partial match found", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["nonexistent-xyz-model"])
    expect(result).toBeUndefined()
  }),
)

it.instance(
  "closest checks multiple query terms against configured models in order",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["nonexistent", "haiku"])
    expect(result).toBeDefined()
    expect(result?.modelID).toContain("haiku")
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "model limit defaults to zero when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("no-limit")].models["model"]
    expect(model.limit.context).toBe(0)
    expect(model.limit.output).toBe(0)
  }),
  {
    config: {
      provider: {
        "no-limit": {
          name: "No Limit Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", tool_call: true } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "provider options are deeply merged",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    // Custom options should be merged
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(30000)
    expect(providers[ProviderV2.ID.anthropic].options.headers["X-Custom"]).toBe("custom-value")
    // anthropic custom loader adds its own headers, they should coexist
    expect(providers[ProviderV2.ID.anthropic].options.headers["anthropic-beta"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          options: { headers: { "X-Custom": "custom-value" }, timeout: 30000 },
        },
      },
    },
  },
)

it.instance(
  "hosted nvidia provider adds billing origin header",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers).toEqual({
      "HTTP-Referer": "https://github.com/tsttkx/tech",
      "X-Title": "stodex",
      "X-BILLING-INVOKE-ORIGIN": "Stodex",
    })
  }),
  {
    config: {
      provider: { nvidia: { ...nvidiaProviderConfig, options: { apiKey: "test-api-key" } } },
    },
  },
)

it.instance(
  "custom nvidia baseURL adds billing origin header",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers).toEqual({
      "HTTP-Referer": "https://github.com/tsttkx/tech",
      "X-Title": "stodex",
      "X-BILLING-INVOKE-ORIGIN": "Stodex",
    })
  }),
  {
    config: {
      provider: {
        nvidia: {
          ...nvidiaProviderConfig,
          options: { apiKey: "test-api-key", baseURL: "http://localhost:8000/v1" },
        },
      },
    },
  },
)

it.instance(
  "explicit nvidia billing origin header is preserved",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers["X-BILLING-INVOKE-ORIGIN"]).toBe("CustomOrigin")
  }),
  {
    config: {
      provider: {
        nvidia: {
          ...nvidiaProviderConfig,
          options: {
            apiKey: "test-api-key",
            baseURL: "http://localhost:8000/v1",
            headers: { "X-BILLING-INVOKE-ORIGIN": "CustomOrigin" },
          },
        },
      },
    },
  },
)

it.instance(
  "custom model uses the explicitly configured provider package",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.openai].models["my-custom-model"]
    expect(model).toBeDefined()
    expect(model.api.npm).toBe("@ai-sdk/openai")
  }),
  {
    config: {
      provider: {
        openai: {
          npm: "@ai-sdk/openai",
          models: {
            "my-custom-model": {
              name: "My Custom Model",
              tool_call: true,
              limit: { context: 8000, output: 2000 },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "custom models use the explicitly configured provider API URL",
  Effect.gen(function* () {
    yield* set("OPENROUTER_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.openrouter]).toBeDefined()

    // New model not in database should inherit api.url from provider
    const intellect = providers[ProviderV2.ID.openrouter].models["prime-intellect/intellect-3"]
    expect(intellect).toBeDefined()
    expect(intellect.api.url).toBe("https://openrouter.ai/api/v1")

    // Another new model should also inherit api.url
    const deepseek = providers[ProviderV2.ID.openrouter].models["deepseek/deepseek-r1-0528"]
    expect(deepseek).toBeDefined()
    expect(deepseek.api.url).toBe("https://openrouter.ai/api/v1")
    expect(deepseek.name).toBe("DeepSeek R1")
  }),
  {
    config: {
      provider: {
        openrouter: {
          npm: "@openrouter/ai-sdk-provider",
          api: "https://openrouter.ai/api/v1",
          models: {
            "prime-intellect/intellect-3": {},
            "deepseek/deepseek-r1-0528": { name: "DeepSeek R1" },
          },
        },
      },
    },
  },
)

it.instance(
  "model variants are generated for configured reasoning models",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.capabilities.reasoning).toBe(true)
    expect(model.variants).toBeDefined()
    expect(Object.keys(model.variants!).length).toBeGreaterThan(0)
  }),
  { config: { provider: { anthropic: anthropicProviderConfig } } },
)

it.instance(
  "model variants can be disabled via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.variants).toBeDefined()
    expect(model.variants!["high"]).toBeUndefined()
    // max variant should still exist
    expect(model.variants!["max"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              variants: { high: { disabled: true } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "model variants can be customized via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.variants!["high"]).toBeDefined()
    expect(model.variants!["high"].thinking.budgetTokens).toBe(20000)
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              variants: { high: { thinking: { type: "enabled", budgetTokens: 20000 } } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "disabled key is stripped from variant config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.variants!["max"]).toBeDefined()
    expect(model.variants!["max"].disabled).toBeUndefined()
    expect(model.variants!["max"].customField).toBe("test")
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              variants: { max: { disabled: false, customField: "test" } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "all variants can be disabled via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.variants).toBeDefined()
    expect(Object.keys(model.variants!).length).toBe(0)
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              variants: { high: { disabled: true }, max: { disabled: true } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "variant config merges with generated variants",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.variants!["high"]).toBeDefined()
    // Should have both the generated thinking config and the custom option
    expect(model.variants!["high"].thinking).toBeDefined()
    expect(model.variants!["high"].extraOption).toBe("custom-value")
  }),
  {
    config: {
      provider: {
        anthropic: {
          ...anthropicProviderConfig,
          models: {
            ...anthropicProviderConfig.models,
            "claude-sonnet-4-20250514": {
              ...anthropicProviderConfig.models["claude-sonnet-4-20250514"],
              variants: { high: { extraOption: "custom-value" } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "variants are filtered for explicitly configured models",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.openai].models["gpt-5"]
    expect(model.variants).toBeDefined()
    expect(model.variants!["high"]).toBeUndefined()
    // Other variants should still exist
    expect(model.variants!["medium"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        openai: {
          ...openaiProviderConfig,
          models: {
            "gpt-5": {
              ...openaiProviderConfig.models["gpt-5"],
              variants: { high: { disabled: true } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "custom model with variants enabled and disabled",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("custom-reasoning")].models["reasoning-model"]
    expect(model.variants).toBeDefined()
    // Enabled variants should exist
    expect(model.variants!["low"]).toBeDefined()
    expect(model.variants!["low"].reasoningEffort).toBe("low")
    expect(model.variants!["medium"]).toBeDefined()
    expect(model.variants!["medium"].reasoningEffort).toBe("medium")
    expect(model.variants!["custom"]).toBeDefined()
    expect(model.variants!["custom"].reasoningEffort).toBe("custom")
    expect(model.variants!["custom"].budgetTokens).toBe(5000)
    // Disabled variant should not exist
    expect(model.variants!["high"]).toBeUndefined()
    // disabled key should be stripped from all variants
    expect(model.variants!["low"].disabled).toBeUndefined()
    expect(model.variants!["medium"].disabled).toBeUndefined()
    expect(model.variants!["custom"].disabled).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "custom-reasoning": {
          name: "Custom Reasoning Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            "reasoning-model": {
              name: "Reasoning Model",
              tool_call: true,
              reasoning: true,
              limit: { context: 128000, output: 16000 },
              variants: {
                low: { reasoningEffort: "low" },
                medium: { reasoningEffort: "medium" },
                high: { reasoningEffort: "high", disabled: true },
                custom: { reasoningEffort: "custom", budgetTokens: 5000 },
              },
            },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: retains baseURL for custom proxy",
  Effect.gen(function* () {
    yield* set("GOOGLE_APPLICATION_CREDENTIALS", "test-creds")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("vertex-proxy")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("vertex-proxy")].options.baseURL).toBe("https://my-proxy.com/v1")
  }),
  {
    config: {
      provider: {
        "vertex-proxy": {
          name: "Vertex Proxy",
          npm: "@ai-sdk/google-vertex",
          api: "https://my-proxy.com/v1",
          env: ["GOOGLE_APPLICATION_CREDENTIALS"],
          models: { "gemini-pro": { name: "Gemini Pro", tool_call: true } },
          options: {
            project: "test-project",
            location: "us-central1",
            baseURL: "https://my-proxy.com/v1",
          },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: supports OpenAI compatible models",
  Effect.gen(function* () {
    yield* set("GOOGLE_APPLICATION_CREDENTIALS", "test-creds")
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("vertex-openai")].models["gpt-4"]
    expect(model).toBeDefined()
    expect(model.api.npm).toBe("@ai-sdk/openai-compatible")
  }),
  {
    config: {
      provider: {
        "vertex-openai": {
          name: "Vertex OpenAI",
          npm: "@ai-sdk/google-vertex",
          env: ["GOOGLE_APPLICATION_CREDENTIALS"],
          models: {
            "gpt-4": {
              name: "GPT-4",
              provider: { npm: "@ai-sdk/openai-compatible", api: "https://api.openai.com/v1" },
            },
          },
          options: { project: "test-project", location: "us-central1" },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: uses REP endpoint for configured Claude continental multi-regions",
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "eu")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://aiplatform.eu.rep.googleapis.com/v1/projects/test-project/locations/eu/publishers/anthropic/models",
    )
  }),
  {
    config: {
      provider: {
        "google-vertex": {
          npm: "@ai-sdk/google-vertex",
          models: {
            "claude-sonnet-4-6@default": {
              provider: { npm: "@ai-sdk/google-vertex/anthropic" },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex Anthropic: uses REP endpoint for configured continental multi-regions",
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "us")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex-anthropic"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://aiplatform.us.rep.googleapis.com/v1/projects/test-project/locations/us/publishers/anthropic/models",
    )
  }),
  {
    config: {
      provider: {
        "google-vertex-anthropic": {
          npm: "@ai-sdk/google-vertex/anthropic",
          models: { "claude-sonnet-4-6@default": {} },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: keeps configured regional Claude endpoints unchanged",
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "europe-west1")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://europe-west1-aiplatform.googleapis.com/v1/projects/test-project/locations/europe-west1/publishers/anthropic/models",
    )
  }),
  {
    config: {
      provider: {
        "google-vertex": {
          npm: "@ai-sdk/google-vertex",
          models: {
            "claude-sonnet-4-6@default": {
              provider: { npm: "@ai-sdk/google-vertex/anthropic" },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "configured cloudflare-ai-gateway loads with env variables",
  Effect.gen(function* () {
    yield* set("CLOUDFLARE_ACCOUNT_ID", "test-account")
    yield* set("CLOUDFLARE_GATEWAY_ID", "test-gateway")
    yield* set("CLOUDFLARE_API_TOKEN", "test-token")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "cloudflare-ai-gateway": {
          npm: "ai-gateway-provider",
          models: { "openai/gpt-5": { name: "GPT-5" } },
        },
      },
    },
  },
)

it.instance(
  "cloudflare-ai-gateway forwards config metadata options",
  Effect.gen(function* () {
    yield* set("CLOUDFLARE_ACCOUNT_ID", "test-account")
    yield* set("CLOUDFLARE_GATEWAY_ID", "test-gateway")
    yield* set("CLOUDFLARE_API_TOKEN", "test-token")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")].options.metadata).toEqual({
      invoked_by: "test",
      project: "stodex",
    })
  }),
  {
    config: {
      provider: {
        "cloudflare-ai-gateway": {
          npm: "ai-gateway-provider",
          models: { "openai/gpt-5": { name: "GPT-5" } },
          options: { metadata: { invoked_by: "test", project: "stodex" } },
        },
      },
    },
  },
)

// Tests that need plugin file setup or multi-instance flows fall back to a
// scoped tmpdir + provideInstance pattern via it.effect.

const instanceStoreLayer = AppNodeBuilder.build(LayerNode.group([InstanceStore.node, InstanceBootstrap.node]), [
  [InstanceStore.bootstrapNode, InstanceBootstrap.node],
])
const provideMultiInstance = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

it.effect("plugin config providers persist after instance dispose", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const configDir = path.join(dir, ".stodex")
    const root = path.join(configDir, "plugin")
    yield* Effect.promise(() => mkdir(root, { recursive: true }))
    yield* Effect.promise(() => markPluginDependenciesReady(configDir))
    yield* Effect.promise(() => markPluginDependenciesReady(Global.Path.config))
    yield* Effect.promise(() =>
      Bun.write(
        path.join(root, "demo-provider.ts"),
        [
          "export default {",
          '  id: "demo.plugin-provider",',
          "  server: async () => ({",
          "    async config(cfg) {",
          "      cfg.provider ??= {}",
          "      cfg.provider.demo = {",
          '        name: "Demo Provider",',
          '        npm: "@ai-sdk/openai-compatible",',
          '        api: "https://example.com/v1",',
          "        models: {",
          "          chat: {",
          '            name: "Demo Chat",',
          "            tool_call: true,",
          "            limit: { context: 128000, output: 4096 },",
          "          },",
          "        },",
          "      }",
          "    },",
          "  }),",
          "}",
          "",
        ].join("\n"),
      ),
    )

    const loadAndList = Effect.gen(function* () {
      const plugin = yield* Plugin.Service
      const provider = yield* Provider.Service
      yield* plugin.init()
      return yield* provider.list()
    }).pipe(provideInstanceEffect(dir))

    const first = yield* loadAndList
    expect(first[ProviderV2.ID.make("demo")]).toBeDefined()
    expect(first[ProviderV2.ID.make("demo")].models[ModelV2.ID.make("chat")]).toBeDefined()

    yield* Effect.promise(() => disposeAllInstances())

    const second = yield* loadAndList
    expect(second[ProviderV2.ID.make("demo")]).toBeDefined()
    expect(second[ProviderV2.ID.make("demo")].models[ModelV2.ID.make("chat")]).toBeDefined()
  }).pipe(provideMultiInstance),
)

it.instance(
  "plugin config enabled and disabled providers are honored",
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const configDir = path.join(instance.directory, ".stodex")
    const root = path.join(configDir, "plugin")
    yield* Effect.promise(() => mkdir(root, { recursive: true }))
    yield* Effect.promise(() => markPluginDependenciesReady(configDir))
    yield* Effect.promise(() =>
      Bun.write(
        path.join(root, "provider-filter.ts"),
        [
          "export default {",
          '  id: "demo.provider-filter",',
          "  server: async () => ({",
          "    async config(cfg) {",
          '      cfg.enabled_providers = ["anthropic", "openai"]',
          '      cfg.disabled_providers = ["openai"]',
          "    },",
          "  }),",
          "}",
          "",
        ].join("\n"),
      ),
    )

    yield* set("ANTHROPIC_API_KEY", "test-anthropic-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
  {
    config: {
      provider: {
        anthropic: anthropicProviderConfig,
        openai: openaiProviderConfig,
      },
    },
  },
)

test("an empty catalog mode does not make the provider catalog unreadable", () => {
  const provider = Provider.fromModelsDevProvider({
    id: "catalog-fixture",
    name: "Catalog fixture",
    env: [],
    models: {
      probe: {
        id: "probe",
        name: "Probe",
        release_date: "2026-09-01",
        attachment: false,
        reasoning: false,
        tool_call: true,
        cost: { input: 1, output: 2 },
        limit: { context: 100_000, output: 10_000 },
        experimental: { modes: { "": {}, fast: { cost: { input: 3, output: 4 } } } },
      },
    },
  })
  expect(Object.keys(provider.models)).toEqual(["probe", "probe-fast"])
  expect(provider.models["probe-fast"].cost.input).toBe(3)
})
