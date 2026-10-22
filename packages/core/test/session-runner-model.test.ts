import { afterEach, describe, expect, test } from "bun:test"
import { LLM } from "@stodex-ai/llm"
import type { AnthropicMessagesBody } from "@stodex-ai/llm/protocols/anthropic-messages"
import type { OpenAIResponsesBody } from "@stodex-ai/llm/protocols/openai-responses"
import { LLMClient } from "@stodex-ai/llm/route"
import { DateTime, Effect } from "effect"
import { Headers } from "effect/unstable/http"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Catalog } from "@stodex-ai/core/catalog"
import { Credential } from "@stodex-ai/core/credential"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Integration } from "@stodex-ai/core/integration"
import { Location } from "@stodex-ai/core/location"
import { ModelV2 } from "@stodex-ai/core/model"
import { Policy } from "@stodex-ai/core/policy"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ProjectV2 } from "@stodex-ai/core/project"
import { SessionRunnerModel } from "@stodex-ai/core/session/runner/model"
import { SessionV2 } from "@stodex-ai/core/session"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { it, testEffect } from "./lib/effect"

type Api =
  | {
      readonly type: "aisdk"
      readonly package: string
      readonly url?: string
      readonly settings?: Record<string, unknown>
    }
  | { readonly type: "native"; readonly url?: string; readonly settings: Record<string, unknown> }

const model = (
  api: Api,
  variants: ModelV2.Info["variants"] = [],
  apiID: ModelV2.ID = ModelV2.ID.make("api-test-model"),
) =>
  ModelV2.Info.make({
    id: ModelV2.ID.make("test-model"),
    providerID: ProviderV2.ID.make("test-provider"),
    name: "Test model",
    api: { id: apiID, ...api },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    request: {
      headers: { "x-test": "header" },
      body: { apiKey: "secret", custom_extension: { enabled: true } },
    },
    variants,
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 100, output: 20 },
  })

const originalThinkingEnv = {
  CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING,
  CLAUDE_CODE_DISABLE_THINKING: process.env.CLAUDE_CODE_DISABLE_THINKING,
  CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL,
  MAX_THINKING_TOKENS: process.env.MAX_THINKING_TOKENS,
}

test("usage cost distinguishes unavailable pricing from explicit zero and preserves context tiers", () => {
  const info = model({ type: "native", settings: {} })
  const tokens = { input: 10, output: 4, reasoning: 2, cache: { read: 5, write: 3 } }
  expect(SessionRunnerModel.usageCost(info, tokens)).toBeUndefined()
  expect(
    SessionRunnerModel.usageCost({ ...info, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }, tokens),
  ).toBe(0)
  const pricing = {
    ...info,
    cost: [
      { input: 2, output: 4, cache: { read: 1, write: 3 } },
      { tier: { type: "context" as const, size: 17 }, input: 4, output: 8, cache: { read: 2, write: 6 } },
    ],
  }
  expect(SessionRunnerModel.usageCost(pricing, tokens)).toBe(0.000116)
  expect(SessionRunnerModel.usageCost(pricing, { ...tokens, input: 9 })).toBe(0.000056)
  expect(SessionRunnerModel.usageCost({ ...info, cost: [pricing.cost[1]!] }, { ...tokens, input: 9 })).toBeUndefined()
})

const resolverLayer = AppNodeBuilder.build(
  LayerNode.group([
    Catalog.node,
    EventV2.node,
    Credential.node,
    Integration.node,
    Policy.node,
    SessionRunnerModel.node,
  ]),
  [[Location.node, Location.boundNode({ directory: AbsolutePath.make("/project") })]],
)
const resolverIt = testEffect(resolverLayer).effect

const resolverSession = SessionV2.Info.make({
  id: SessionV2.ID.make("ses_hook_model"),
  projectID: ProjectV2.ID.global,
  title: "test",
  model: { id: ModelV2.ID.make("large"), providerID: ProviderV2.ID.make("primary") },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: { directory: AbsolutePath.make("/project") },
})

it.effect("default effort reaches the native request while explicit model defaults win", () =>
  Effect.gen(function* () {
    const catalog = model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }, [
      { id: ModelV2.VariantID.make("low"), headers: {}, body: { reasoning: { effort: "low" } } },
      { id: ModelV2.VariantID.make("high"), headers: {}, body: { reasoning: { effort: "high" } } },
    ])
    const selected = { ...resolverSession, model: { id: catalog.id, providerID: catalog.providerID } }
    const resolved = yield* SessionRunnerModel.resolve(selected, catalog)
    const prepared = yield* LLMClient.prepare<OpenAIResponsesBody>(LLM.request({ model: resolved, prompt: "hello" }))
    expect(prepared.body.reasoning?.effort).toBe("high")
    const configured = yield* SessionRunnerModel.resolve(
      selected,
      ModelV2.Info.make({
        ...catalog,
        request: { ...catalog.request, body: { reasoning: { effort: "low", summary: "auto" } } },
      }),
    )
    const second = yield* LLMClient.prepare<OpenAIResponsesBody>(LLM.request({ model: configured, prompt: "hello" }))
    expect(second.body.reasoning).toEqual({ effort: "low", summary: "auto" })
  }),
)

const addResolverModel = (catalog: Catalog.Draft, provider: string, id: string, cost: number) => {
  const providerID = ProviderV2.ID.make(provider)
  const modelID = ModelV2.ID.make(id)
  catalog.provider.update(providerID, (value) => {
    value.api = { type: "aisdk", package: "@ai-sdk/openai", url: `https://${provider}.example/v1` }
    value.request.body.apiKey = "secret"
  })
  catalog.model.update(providerID, modelID, (value) => {
    value.name = id
    value.api = {
      id: modelID,
      type: "aisdk",
      package: "@ai-sdk/openai",
      url: `https://${provider}.example/v1`,
      settings: {},
    }
    value.capabilities.input = ["text"]
    value.capabilities.output = ["text"]
    value.capabilities.tools = true
    value.cost = [{ input: cost, output: cost, cache: { read: 0, write: 0 } }]
    value.time.released = Date.now()
    value.status = "active"
    value.enabled = true
    value.limit = { context: 100_000, output: 4_000 }
  })
}

afterEach(() => {
  Object.entries(originalThinkingEnv).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
})

describe("SessionRunnerModel", () => {
  resolverIt("prices each catalog alias independently of its shared provider model ID", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        addResolverModel(draft, "primary", "discounted", 2)
        addResolverModel(draft, "primary", "provider-model", 100)
        for (const id of ["large", "discounted"])
          draft.model.update(ProviderV2.ID.make("primary"), ModelV2.ID.make(id), (value) => {
            value.api.id = ModelV2.ID.make("provider-model")
          })
      })
      const models = yield* SessionRunnerModel.Service
      const large = yield* models.resolve(resolverSession)
      const discounted = yield* models.resolveHook(resolverSession, "discounted")
      const usage = { input: 1_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } }
      expect(String(large.id)).toBe("provider-model")
      expect(String(discounted.id)).toBe("provider-model")
      expect(yield* models.cost(large, usage)).toBe(0.03)
      expect(yield* models.cost(discounted, usage)).toBe(0.003)
    }),
  )

  resolverIt("retains known pricing when the provider model ID is not a catalog key", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        draft.model.update(ProviderV2.ID.make("primary"), ModelV2.ID.make("large"), (value) => {
          value.api.id = ModelV2.ID.make("uncatalogued-provider-model")
        })
      })
      const models = yield* SessionRunnerModel.Service
      const resolved = yield* models.resolve(resolverSession)
      expect(
        yield* models.cost(resolved, { input: 1_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
      ).toBe(0.02)
    }),
  )

  resolverIt("uses the selected agent model, request settings, and variant when the Session model is omitted", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        addResolverModel(draft, "other", "agent-model", 10)
        draft.model.update(ProviderV2.ID.make("other"), ModelV2.ID.make("agent-model"), (value) => {
          value.variants.push({
            id: ModelV2.VariantID.make("high"),
            headers: { "x-priority": "variant" },
            body: { temperature: 0.2 },
          })
        })
      })
      const agentID = AgentV2.ID.make("reviewer")
      const agent = {
        id: agentID,
        info: {
          ...AgentV2.Info.empty(agentID),
          model: {
            providerID: ProviderV2.ID.make("other"),
            id: ModelV2.ID.make("agent-model"),
            variant: ModelV2.VariantID.make("high"),
          },
          request: {
            headers: { "x-agent": "reviewer", "x-priority": "agent" },
            body: { agent_option: true, temperature: 0.7 },
          },
        },
      } satisfies AgentV2.Selection
      const session = SessionV2.Info.make({ ...resolverSession, model: undefined })

      const resolved = yield* SessionRunnerModel.Service.use((models) => models.resolve(session, agent))

      expect(resolved).toMatchObject({ provider: "other", id: "agent-model" })
      expect(resolved.route.defaults.headers).toMatchObject({
        "x-agent": "reviewer",
        "x-priority": "variant",
      })
      expect(resolved.route.defaults.http?.body).toMatchObject({ agent_option: true, temperature: 0.2 })
    }),
  )

  resolverIt("keeps an explicit Session model ahead of the selected agent model", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        addResolverModel(draft, "other", "agent-model", 10)
      })
      const agentID = AgentV2.ID.make("reviewer")
      const agent = {
        id: agentID,
        info: {
          ...AgentV2.Info.empty(agentID),
          model: { providerID: ProviderV2.ID.make("other"), id: ModelV2.ID.make("agent-model") },
          request: { headers: { "x-agent": "reviewer" }, body: { agent_option: true } },
        },
      } satisfies AgentV2.Selection

      const resolved = yield* SessionRunnerModel.Service.use((models) => models.resolve(resolverSession, agent))

      expect(resolved).toMatchObject({ provider: "primary", id: "large" })
      expect(resolved.route.defaults.headers).toMatchObject({ "x-agent": "reviewer" })
      expect(resolved.route.defaults.http?.body).toMatchObject({ agent_option: true })
    }),
  )

  resolverIt("uses the current provider's small fast model for an unconfigured Prompt hook", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        addResolverModel(draft, "primary", "haiku-small", 2)
      })

      const resolved = yield* SessionRunnerModel.Service.use((models) => models.resolveHook(resolverSession))

      expect(String(resolved.provider)).toBe("primary")
      expect(String(resolved.id)).toBe("haiku-small")
    }),
  )

  resolverIt("resolves bare and qualified Prompt hook model settings exactly", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      yield* catalog.transform((draft) => {
        addResolverModel(draft, "primary", "large", 20)
        addResolverModel(draft, "primary", "custom-fast", 3)
        addResolverModel(draft, "other", "remote-mini", 1)
      })
      const models = yield* SessionRunnerModel.Service

      const bare = yield* models.resolveHook(resolverSession, "custom-fast")
      const qualified = yield* models.resolveHook(resolverSession, "other/remote-mini")

      expect(bare).toMatchObject({ provider: "primary", id: "custom-fast" })
      expect(qualified).toMatchObject({ provider: "other", id: "remote-mini" })
    }),
  )

  it.effect("maps catalog OpenAI AI SDK models into native Responses routes", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
      )

      expect(resolved).toMatchObject({ id: "api-test-model", provider: "test-provider" })
      expect(resolved.route).toMatchObject({
        id: "openai-responses",
        endpoint: { baseURL: "https://openai.example/v1" },
        defaults: {
          headers: { "x-test": "header" },
          limits: { context: 100, output: 20 },
          http: { body: { custom_extension: { enabled: true } } },
        },
      })
    }),
  )

  it.effect("keeps catalog apiKey credentials out of provider JSON", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
      )
      const prepared = yield* LLMClient.prepare(LLM.request({ model: resolved, prompt: "Hello" }))

      expect(JSON.stringify(prepared.body)).not.toContain("apiKey")
      expect(JSON.stringify(prepared.body)).not.toContain("secret")
    }),
  )

  for (const pkg of ["@ai-sdk/openai", "@ai-sdk/openai-compatible", "@ai-sdk/anthropic"]) {
    it.effect(`preserves local context settings without leaking them through ${pkg}`, () =>
      Effect.gen(function* () {
        const resolved = yield* SessionRunnerModel.fromCatalogModel(
          ModelV2.Info.make({
            ...model({ type: "aisdk", package: pkg, url: "https://relay.example/v1" }),
            limit: { context: 200_000, input: 180_000, output: 20_000 },
            autoCompactTokens: 160_000,
          }),
        )
        expect(resolved.route.defaults.limits).toMatchObject({
          context: 200_000,
          input: 180_000,
          autoCompactTokens: 160_000,
        })
        const prepared = yield* LLMClient.prepare(LLM.request({ model: resolved, prompt: "Hello" }))
        expect(prepared.body).not.toHaveProperty("contextWindow")
        expect(prepared.body).not.toHaveProperty("autoCompactTokens")
      }),
    )
  }

  it.effect("sends configured Responses thinking and encrypted replay options in the provider body", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
          request: {
            headers: {},
            body: {
              apiKey: "secret",
              store: false,
              include: ["reasoning.encrypted_content"],
              reasoning: { effort: "high", summary: "auto" },
            },
          },
        }),
      )
      const prepared = yield* LLMClient.prepare<OpenAIResponsesBody>(
        LLM.request({ model: resolved, prompt: "Think before answering" }),
      )

      expect(prepared.body.store).toBe(false)
      expect(prepared.body.include).toEqual(["reasoning.encrypted_content"])
      expect(prepared.body.reasoning).toEqual({ effort: "high", summary: "auto" })
    }),
  )

  it.effect("keeps proxy-supported max effort in the raw Responses boundary and the turn snapshot", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
          request: {
            headers: {},
            body: { store: false, reasoning: { effort: "max", summary: "auto" } },
          },
        }),
      )
      const runtime = SessionRunnerModel.runtimeOptions(resolved)
      const prepared = yield* LLMClient.prepare<OpenAIResponsesBody>(
        LLM.request({ model: resolved, prompt: "Use maximum effort", ...runtime }),
      )

      expect(runtime.effort).toBe("max")
      expect(prepared.metadata?.effort).toBe("max")
      expect(prepared.model.route.defaults.http?.body?.reasoning).toEqual({ effort: "max", summary: "auto" })
    }),
  )

  it.effect("uses merged API settings for OpenAI-compatible auth and request defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({
            type: "aisdk",
            package: "@ai-sdk/openai-compatible",
            url: "https://compatible.example/v1",
            settings: { apiKey: "settings-secret", compatibility: "strict", concurrency: { max: 1, group: "account" } },
          }),
          request: { headers: {}, body: {} },
        }),
      )
      const request = LLM.request({ model: resolved, prompt: "Hello" })
      const headers = yield* resolved.route.auth.apply({
        request,
        method: "POST",
        url: "https://compatible.example/v1/chat/completions",
        body: "{}",
        headers: Headers.empty,
      })

      expect(headers.authorization).toBe("Bearer settings-secret")
      expect(resolved.route.defaults.http?.body).toEqual({})
      expect(resolved.route.defaults.http?.concurrency).toEqual({ max: 1, group: "account" })
    }),
  )

  it.effect("overlays selected OpenAI Session variant bodies", () =>
    Effect.gen(function* () {
      const catalog = model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }, [
        {
          id: ModelV2.VariantID.make("high"),
          headers: { "x-variant": "high" },
          body: {
            store: false,
            service_tier: "priority",
            temperature: 0.2,
            reasoning: { effort: "high" },
          },
        },
      ])
      const session = SessionV2.Info.make({
        id: SessionV2.ID.make("ses_model_variant"),
        projectID: ProjectV2.ID.global,
        title: "test",
        model: {
          id: catalog.id,
          providerID: catalog.providerID,
          variant: ModelV2.VariantID.make("high"),
        },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: { directory: AbsolutePath.make("/project") },
      })

      const resolved = yield* SessionRunnerModel.resolve(session, catalog)

      expect(resolved.route.defaults.headers).toMatchObject({ "x-test": "header", "x-variant": "high" })
      expect(resolved.route.defaults.http?.body).toEqual({
        custom_extension: { enabled: true },
        store: false,
        service_tier: "priority",
        temperature: 0.2,
        reasoning: { effort: "high" },
      })
    }),
  )

  it.effect("overlays selected OpenAI-compatible Session variant bodies", () =>
    Effect.gen(function* () {
      const catalog = model(
        { type: "aisdk", package: "@ai-sdk/openai-compatible", url: "https://compatible.example/v1" },
        [
          {
            id: ModelV2.VariantID.make("high"),
            headers: {},
            body: { store: false, reasoning_effort: "high" },
          },
        ],
      )
      const session = SessionV2.Info.make({
        id: SessionV2.ID.make("ses_compatible_variant"),
        projectID: ProjectV2.ID.global,
        title: "test",
        model: { id: catalog.id, providerID: catalog.providerID, variant: ModelV2.VariantID.make("high") },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: { directory: AbsolutePath.make("/project") },
      })

      const resolved = yield* SessionRunnerModel.resolve(session, catalog)

      expect(resolved.route.defaults.http?.body).toEqual({
        custom_extension: { enabled: true },
        store: false,
        reasoning_effort: "high",
      })
    }),
  )

  it.effect("rejects an explicit unavailable Session variant during model resolution", () =>
    Effect.gen(function* () {
      const catalog = model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" })
      const session = SessionV2.Info.make({
        id: SessionV2.ID.make("ses_model_variant_unavailable"),
        projectID: ProjectV2.ID.global,
        title: "test",
        model: {
          id: catalog.id,
          providerID: catalog.providerID,
          variant: ModelV2.VariantID.make("unknown"),
        },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: { directory: AbsolutePath.make("/project") },
      })

      const failure = yield* SessionRunnerModel.resolve(session, catalog).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.VariantUnavailableError",
        providerID: "test-provider",
        modelID: "test-model",
        variant: "unknown",
      })
      expect(failure.message).toBe(
        "Variant unavailable for test-provider/test-model: unknown. Select a supported effort; no lower effort was substituted.",
      )
    }),
  )

  it.effect("overlays selected Anthropic Session variant bodies", () =>
    Effect.gen(function* () {
      const catalog = model({ type: "aisdk", package: "@ai-sdk/anthropic", url: "https://anthropic.example/v1" }, [
        {
          id: ModelV2.VariantID.make("high"),
          headers: {},
          body: { thinking: { type: "enabled", budget_tokens: 12000 } },
        },
      ])
      const session = SessionV2.Info.make({
        id: SessionV2.ID.make("ses_anthropic_variant"),
        projectID: ProjectV2.ID.global,
        title: "test",
        model: { id: catalog.id, providerID: catalog.providerID, variant: ModelV2.VariantID.make("high") },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: { directory: AbsolutePath.make("/project") },
      })

      const resolved = yield* SessionRunnerModel.resolve(session, catalog)

      expect(resolved.route.defaults.http?.body).toEqual({
        custom_extension: { enabled: true },
        thinking: { type: "enabled", budget_tokens: 12000 },
      })
    }),
  )

  it.effect("maps catalog Anthropic AI SDK models into native routes", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://api.anthropic.com/v1" },
          [],
          ModelV2.ID.make("future-claude-model"),
        ),
      )

      expect(resolved.route).toMatchObject({
        id: "anthropic-messages",
        endpoint: { baseURL: "https://api.anthropic.com/v1" },
      })
      const prepared = yield* LLMClient.prepare<AnthropicMessagesBody>(
        LLM.request({ model: resolved, prompt: "Think before answering" }),
      )
      expect(prepared.body.thinking).toEqual({ type: "adaptive" })
      expect(SessionRunnerModel.runtimeOptions(resolved)).toEqual({
        thinking: { type: "adaptive" },
        effort: undefined,
      })
    }),
  )

  it.effect("always uses adaptive thinking for Opus and Sonnet 4.6 even with an explicit budget", () =>
    Effect.gen(function* () {
      const resolved = yield* Effect.all(
        ["claude-opus-4-6", "claude-sonnet-4-6"].map((id) =>
          SessionRunnerModel.fromCatalogModel(
            ModelV2.Info.make({
              ...model(
                { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://proxy.example/v1" },
                [],
                ModelV2.ID.make(id),
              ),
              request: { headers: {}, body: { thinking: { type: "enabled", budget_tokens: 12 } } },
            }),
          ),
        ),
      )

      expect(resolved.map((item) => SessionRunnerModel.runtimeOptions(item).thinking)).toEqual([
        { type: "adaptive" },
        { type: "adaptive" },
      ])
    }),
  )

  it.effect("restores budgeted thinking when adaptive thinking is disabled", () =>
    Effect.gen(function* () {
      process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = "true"
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model(
            { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://proxy.example/v1" },
            [],
            ModelV2.ID.make("claude-sonnet-4-6"),
          ),
          request: { headers: {}, body: { thinking: { type: "enabled", budget_tokens: 12 } } },
        }),
      )

      expect(SessionRunnerModel.runtimeOptions(resolved).thinking).toEqual({ type: "enabled", budgetTokens: 12 })
    }),
  )

  it.effect("disables thinking from the source environment gate", () =>
    Effect.gen(function* () {
      process.env.CLAUDE_CODE_DISABLE_THINKING = "true"
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://api.anthropic.com/v1" },
          [],
          ModelV2.ID.make("claude-opus-4-6"),
        ),
      )

      expect(SessionRunnerModel.runtimeOptions(resolved).thinking).toEqual({ type: "disabled" })
    }),
  )

  it.effect("matches first-party and third-party thinking capability defaults", () =>
    Effect.gen(function* () {
      const claude3 = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://api.anthropic.com/v1" },
          [],
          ModelV2.ID.make("claude-3-7-sonnet"),
        ),
      )
      const proxyUnknown = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://proxy.example/v1" },
          [],
          ModelV2.ID.make("future-model"),
        ),
      )
      const proxySonnet = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://proxy.example/v1" },
          [],
          ModelV2.ID.make("claude-sonnet-4-5"),
        ),
      )

      expect(SessionRunnerModel.runtimeOptions(claude3).thinking).toBeUndefined()
      expect(SessionRunnerModel.runtimeOptions(proxyUnknown).thinking).toBeUndefined()
      expect(SessionRunnerModel.runtimeOptions(proxySonnet).thinking).toEqual({ type: "enabled", budgetTokens: 19 })
    }),
  )

  it.effect("uses MAX_THINKING_TOKENS and clamps it to the model output limit", () =>
    Effect.gen(function* () {
      process.env.MAX_THINKING_TOKENS = "1000"
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://api.anthropic.com/v1" },
          [],
          ModelV2.ID.make("claude-sonnet-4-5"),
        ),
      )

      expect(SessionRunnerModel.runtimeOptions(resolved).thinking).toEqual({ type: "enabled", budgetTokens: 19 })
    }),
  )

  it.effect("resolves Claude effort from the environment and preserves OpenAI effort vocabulary", () =>
    Effect.gen(function* () {
      process.env.CLAUDE_CODE_EFFORT_LEVEL = "max"
      const sonnet = yield* SessionRunnerModel.fromCatalogModel(
        model(
          { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://proxy.example/v1" },
          [],
          ModelV2.ID.make("claude-sonnet-4-6"),
        ),
      )
      const openai = yield* Effect.all(
        ["none", "minimal", "xhigh"].map((effort) =>
          SessionRunnerModel.fromCatalogModel(
            ModelV2.Info.make({
              ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
              request: { headers: {}, body: { reasoning: { effort } } },
            }),
          ),
        ),
      )

      expect(SessionRunnerModel.runtimeOptions(sonnet).effort).toBe("max")
      expect(openai.map((item) => SessionRunnerModel.runtimeOptions(item).effort)).toEqual(["none", "minimal", "xhigh"])
    }),
  )

  it.effect("uses resolved credentials for bearer auth", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
          request: { headers: {}, body: {} },
        }),
        Credential.Key.make({ type: "key", key: "secret" }),
      )
      const request = LLM.request({ model: resolved, prompt: "Hello" })
      const headers = yield* resolved.route.auth.apply({
        request,
        method: "POST",
        url: "https://openai.example/v1/responses",
        body: "{}",
        headers: Headers.empty,
      })

      expect(headers.authorization).toBe("Bearer secret")
    }),
  )

  it.effect("prefers stored credentials over configured auth", () =>
    Effect.gen(function* () {
      const credential = Credential.Key.make({ type: "key", key: "stored-secret", metadata: { tenant: "work" } })
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
          request: { headers: {}, body: { apiKey: "configured-secret" } },
        }),
        credential,
      )
      const headers = yield* resolved.route.auth.apply({
        request: LLM.request({ model: resolved, prompt: "Hello" }),
        method: "POST",
        url: "https://openai.example/v1/responses",
        body: "{}",
        headers: Headers.empty,
      })

      expect(headers.authorization).toBe("Bearer stored-secret")
      expect(resolved.route.defaults.http?.body).toEqual({ tenant: "work" })
    }),
  )

  it.effect("does not project OAuth account metadata into the request body", () =>
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.fromCatalogModel(
        ModelV2.Info.make({
          ...model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
          request: { headers: {}, body: {} },
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "secret",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { server: "https://console.example", orgID: "org_123" },
        }),
      )

      expect(resolved.route.defaults.http?.body).toEqual({})
    }),
  )

  it.effect("rejects catalog APIs without a native route", () =>
    Effect.gen(function* () {
      const failure = yield* SessionRunnerModel.fromCatalogModel(
        model({ type: "aisdk", package: "@ai-sdk/google", url: "https://google.example/v1" }),
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.UnsupportedApiError",
        providerID: "test-provider",
        modelID: "test-model",
        api: "aisdk:@ai-sdk/google",
      })
      expect(failure.message).toBe("Unsupported API for test-provider/test-model: aisdk:@ai-sdk/google")
    }),
  )

  it.effect("reports whether a catalog model has a supported native route", () =>
    Effect.sync(() => {
      expect(
        SessionRunnerModel.supported(
          model({ type: "aisdk", package: "@ai-sdk/openai", url: "https://openai.example/v1" }),
        ),
      ).toBe(true)
      expect(
        SessionRunnerModel.supported(
          model({ type: "aisdk", package: "@ai-sdk/google", url: "https://google.example/v1" }),
        ),
      ).toBe(false)
      expect(SessionRunnerModel.supported(model({ type: "native", settings: {} }))).toBe(false)
    }),
  )
})
