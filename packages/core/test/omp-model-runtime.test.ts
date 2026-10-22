import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { LLM } from "@stodex-ai/llm"
import { LLMClient } from "@stodex-ai/llm/route"
import { ModelV2 } from "../src/model"
import { ProviderV2 } from "../src/provider"
import { applyModelPolicy } from "../src/model-policy"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionSchema } from "../src/session/schema"

function catalog(id: string, providerID: string, npm: string, url: string) {
  const provider = ProviderV2.Info.empty(ProviderV2.ID.make(providerID))
  const model = structuredClone(ModelV2.Info.empty(provider.id, ModelV2.ID.make(id))) as ModelV2.MutableInfo
  model.api = { id: model.id, type: "aisdk", package: npm, url, settings: {} }
  model.capabilities = { tools: true, reasoning: true, input: ["text"], output: ["text"] }
  model.limit = { context: 200_000, output: 32_768 }
  applyModelPolicy(model, provider)
  return model
}

async function prepare(model: ModelV2.MutableInfo, variant?: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const resolved = yield* SessionRunnerModel.resolve(
        {
          model: {
            providerID: model.providerID,
            id: model.id,
            variant: variant === undefined ? undefined : ModelV2.VariantID.make(variant),
          },
        } as SessionSchema.Info,
        model,
      )
      const options = SessionRunnerModel.runtimeOptions(resolved)
      const request = yield* LLMClient.prepare<Record<string, unknown>>(
        LLM.request({ model: resolved, ...options, prompt: "hello" }),
      )
      return { options, body: request.body }
    }),
  )
}

test("catalog models are encodable by the HTTP JSON codec", () => {
  for (const [id, provider, npm, url] of [
    ["gpt-5.4", "openai", "@ai-sdk/openai", "https://api.openai.com/v1"],
    ["deepseek-chat", "deepseek", "@ai-sdk/openai-compatible", "https://api.deepseek.com/v1"],
    ["claude-sonnet-4-5", "anthropic", "@ai-sdk/anthropic", "https://api.anthropic.com/v1"],
  ]) {
    const model = catalog(id, provider, npm, url)
    const encoded = Schema.encodeSync(Schema.toCodecJson(ModelV2.Info))(model)
    expect(encoded).toEqual(JSON.parse(JSON.stringify(model)))
  }
})

test("OMP adaptive effort, budget thinking and off reach the actual Anthropic request", async () => {
  const adaptive = catalog("claude-opus-4-6", "anthropic", "@ai-sdk/anthropic", "https://api.anthropic.com/v1")
  expect((await prepare(adaptive, "max")).body).toMatchObject({
    thinking: { type: "adaptive" },
    output_config: { effort: "max" },
  })
  adaptive.request.body.output_config = { effort: "high" }
  const off = await prepare(adaptive, "none")
  expect(off.body.thinking).toBeUndefined()
  expect(off.body.output_config).toBeUndefined()
  const budget = catalog("claude-sonnet-4-5", "anthropic", "@ai-sdk/anthropic", "https://api.anthropic.com/v1")
  budget.limit.output = 8_000
  expect((await prepare(budget, "high")).body).toMatchObject({
    max_tokens: 8_000,
    thinking: { type: "enabled", budget_tokens: 4_000 },
  })
})

test("unsupported effort fails before requesting; supported effort preserves Responses defaults", async () => {
  const model = catalog("gpt-5.4", "openai", "@ai-sdk/openai", "https://api.openai.com/v1")
  model.request.body = { apiKey: "test-only-key", reasoning: { effort: "low", summary: "auto" }, store: false }
  await expect(prepare(model, "max")).rejects.toThrow("Variant unavailable")
  const result = await prepare(model, "xhigh")
  expect(result.options.effort).toBe("xhigh")
  expect(result.body.reasoning).toEqual({ effort: "xhigh", summary: "auto" })
  expect(result.body.apiKey).toBeUndefined()
  expect(result.body.max_output_tokens).toBe(32_768)
  model.omitMaxOutputTokens = true
  expect((await prepare(model, "high")).body.max_output_tokens).toBeUndefined()
})

test("OMP host-specific effort remapping is shared by Chat requests", async () => {
  const model = catalog("grok-4.6", "xai", "@ai-sdk/openai-compatible", "https://api.x.ai/v1")
  const result = await prepare(model, "minimal")
  expect(result.options.effort).toBe("minimal")
  expect(result.body.reasoning_effort).toBe("low")
  model.requestModelId = "upstream-model"
  expect((await prepare(model, "high")).body.model).toBe("upstream-model")
})

test("OMP Qwen template controls and GLM off dialect reach the provider body", async () => {
  const qwen = catalog("qwen3.8-27b", "vllm", "@ai-sdk/openai-compatible", "http://127.0.0.1:8000/v1")
  const enabled = await prepare(qwen, "medium")
  expect(enabled.body.chat_template_kwargs).toMatchObject({ enable_thinking: true, reasoning_effort: "medium" })
  expect(enabled.body.reasoning_effort).toBeUndefined()
  expect(qwen.thinking?.requiresEffort).toBe(true)
  await expect(prepare(qwen, "none")).rejects.toThrow("Variant unavailable")
  const toggle = catalog("Qwen3-8B", "vllm", "@ai-sdk/openai-compatible", "http://127.0.0.1:8000/v1")
  expect((await prepare(toggle, "none")).body.chat_template_kwargs).toMatchObject({ enable_thinking: false })
  const glm = catalog("glm-4.7", "zai", "@ai-sdk/openai-compatible", "https://api.z.ai/api/paas/v4")
  expect((await prepare(glm, "none")).body.thinking).toMatchObject({ type: "disabled" })
})

test("OMP Chat output fields clamp to the provider cap and OpenRouter can omit defaults", async () => {
  const chat = catalog("gpt-5.4", "openai", "@ai-sdk/openai-compatible", "https://api.openai.com/v1")
  chat.limit.output = 128000
  const body = (await prepare(chat, "high")).body
  expect(body.max_tokens).toBeUndefined()
  expect(body.max_completion_tokens).toBe(64000)
  const router = catalog("openai/gpt-5.4", "openrouter", "@ai-sdk/openai-compatible", "https://openrouter.ai/api/v1")
  const routed = (await prepare(router, "high")).body
  expect(routed.max_tokens).toBeUndefined()
  expect(routed.max_completion_tokens).toBeUndefined()
})

test("new Haiku adaptive thinking does not collide with legacy budget policy", async () => {
  const modern = catalog("claude-haiku-5-5", "anthropic", "@ai-sdk/anthropic", "https://api.anthropic.com/v1")
  expect(modern.thinking?.mode).toBe("anthropic-adaptive")
  expect((await prepare(modern, "max")).body).toMatchObject({
    thinking: { type: "adaptive" },
    output_config: { effort: "max" },
  })
  const legacy = catalog("claude-haiku-4-5", "anthropic", "@ai-sdk/anthropic", "https://api.anthropic.com/v1")
  expect(legacy.thinking?.mode).toBe("budget")
  expect((await prepare(legacy, "high")).body.thinking).toMatchObject({ type: "enabled" })
})

test("unsupported configured defaults and disabled efforts cannot fall back at request time", async () => {
  const model = catalog("gpt-5.4", "openai", "@ai-sdk/openai", "https://api.openai.com/v1")
  model.request.body.reasoning = { effort: "max" }
  await expect(prepare(model)).rejects.toThrow("Variant unavailable")
  model.request.body = {}
  model.variants = model.variants.filter((variant) => variant.id !== "high")
  await expect(prepare(model, "high")).rejects.toThrow("Variant unavailable")
})
