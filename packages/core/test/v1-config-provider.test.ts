import { expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigModelAPI } from "@opencode-ai/core/config/model-api"
import { ConfigMigrateV1 } from "@opencode-ai/core/v1/config/migrate"

test("model context settings validate token counts and preserve defaults", () => {
  const entry = { providerName: "Relay", catalogProvider: "openai", model: "test", apiFormat: "openai_chat", baseUrl: "https://relay.test/v1", apiKey: "secret" }
  const decode = Schema.decodeUnknownSync(ConfigModelAPI.Info)
  const defaults = { context: 500_000, input: 180_000, output: 32_000 }
  expect(ConfigModelAPI.limits(decode(entry), defaults)).toEqual(defaults)
  const configured = decode({ ...entry, contextWindow: 200_000, autoCompactTokens: 160_000 })
  expect(ConfigModelAPI.limits(configured, defaults)).toEqual({ ...defaults, context: 200_000 })
  expect(ConfigMigrateV1.migrate({ models: [configured] }).models?.[0]).toEqual(configured)
  for (const field of ["contextWindow", "autoCompactTokens"]) {
    for (const value of [0, -1, 1.5, Infinity, "160000"]) {
      expect(() => decode({ ...entry, [field]: value })).toThrow()
    }
  }
  expect(() => ConfigModelAPI.limits(decode({ ...entry, contextWindow: 200_000, autoCompactTokens: 170_001 }), defaults)).toThrow("at most 170000")
  expect(() => ConfigModelAPI.limits(decode({ ...entry, autoCompactTokens: 180_001 }), defaults)).toThrow("at most 180000")
  expect(() => ConfigModelAPI.limits(decode({ ...entry, autoCompactTokens: 1 }), { context: 0, output: 0 })).toThrow("at most 0")
})

test("disabled V1 variants are configuration metadata, never provider JSON", () => {
  const migrated = ConfigMigrateV1.migrate({ provider: {
    custom: { npm: "@ai-sdk/openai", models: { model: { variants: {
      high: { disabled: true, reasoningEffort: "high" },
      low: { disabled: false, reasoningEffort: "low" },
    } } } },
  } })
  expect(migrated.providers?.custom?.models?.model?.variants).toEqual([
    { id: "high", disabled: true, body: { reasoning: { effort: "high" } } },
    { id: "low", disabled: false, body: { reasoning: { effort: "low" } } },
  ])
})

test("model API effort accepts an ordered array of supported reasoning levels", () => {
  const model = Schema.decodeUnknownSync(ConfigModelAPI.Info)({
    providerName: "CodeMao",
    catalogProvider: "openai",
    model: "gpt-5.6",
    apiFormat: "openai_chat",
    baseUrl: "https://codemao.test/v1",
    apiKey: "secret",
    effort: ["low", "medium", "high", "xhigh", "max"],
  })

  expect(model.effort).toEqual(["low", "medium", "high", "xhigh", "max"])
  expect(() => Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...model, effort: ["unsupported"] })).toThrow()
})

test("model APIs survive V1 config migration without becoming providers", () => {
  const migrated = ConfigMigrateV1.migrate({
    models: [
      {
        providerName: "CodeMao",
        catalogProvider: "openai",
        model: "gpt-5.6",
        apiFormat: "openai_chat",
        baseUrl: "https://codemao.test/v1",
        apiKey: "secret",
        effort: ["max", "low", "high"],
      },
    ],
  })

  expect(migrated.models?.[0]?.providerName).toBe("CodeMao")
  expect(migrated.models?.[0]?.effort).toEqual(["max", "low", "high"])
  expect(migrated.providers).toBeUndefined()
})

test("model API protocol routing is explicit", () => {
  expect(ConfigModelAPI.packageName("openai_chat")).toBe("@ai-sdk/openai-compatible")
  expect(ConfigModelAPI.packageName("openai_responses")).toBe("@ai-sdk/openai")
  expect(ConfigModelAPI.packageName("anthropic_messages")).toBe("@ai-sdk/anthropic")
  expect(ConfigModelAPI.requestBody("openai_responses")).toEqual({
    store: false,
    include: ["reasoning.encrypted_content"],
    reasoning: { summary: "auto" },
  })
  expect(ConfigModelAPI.variantBody("openai_responses", "high")).toEqual({
    store: false,
    include: ["reasoning.encrypted_content"],
    reasoning: { effort: "high", summary: "auto" },
  })
  expect(ConfigModelAPI.variantBody("anthropic_messages", "high")).toEqual({
    output_config: { effort: "high" },
  })
})
