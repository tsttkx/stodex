import { expect, test } from "bun:test"
import { ConfigModelAPI } from "@stodex-ai/core/config/model-api"
import type { ModelV2Info } from "@stodex-ai/sdk/v2/types"
import { Schema } from "effect"
import { castDraft } from "immer"

function mutable(input: ConfigModelAPI.Info): ModelV2Info {
  return castDraft(structuredClone(ConfigModelAPI.customModel(input)))
}

const config = {
  providerName: "Relay",
  catalogProvider: "missing",
  model: "vendor/Case-Sensitive:Alias",
  apiFormat: "openai_chat" as const,
  baseUrl: "https://relay.test/v1",
  apiKey: "test-key",
}

test("model effort configuration normalizes case without reordering levels or changing the model ID", () => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({
    ...config,
    effort: ["None", "MINIMAL", "Low", "mEdIuM", "High", "XHIGH", "Max"],
    defaultEffort: "High",
  })
  expect(input.effort).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
  expect(input.defaultEffort).toBe("high")
  expect(input.model).toBe(config.model)
})

test.each([
  { effort: ["Low", "Ultra"] },
  { effort: ["Low", "High"], defaultEffort: "Ultra" },
  { effort: ["Low", "High"], defaultEffort: "Max" },
  { effort: [], defaultEffort: "High" },
])("model effort configuration rejects unknown or unavailable defaults: %j", (invalid) => {
  expect(() => Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...config, ...invalid })).toThrow()
})

test.each([false, true])(
  "an explicit default effort overrides endpoint and catalog defaults: catalog=%s",
  (matched) => {
    const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({
      ...config,
      effort: ["Low", "High", "Max"],
      defaultEffort: "High",
    })
    const model = mutable(input)
    expect(model.request.variant).toBe("high")
    expect(model.thinking?.defaultLevel).toBe("high")
    model.request.variant = "max"
    ConfigModelAPI.applyMetadata(
      model,
      input,
      { id: input.model, effort: { levels: ["low", "high", "max"], default: "max" } },
      matched,
    )
    expect(model.request.variant).toBe("high")
    expect(model.thinking?.defaultLevel).toBe("high")
    expect(model.variants.map((variant) => variant.id)).toEqual(["low", "high", "max"])
    expect(model.api.id).toBe(config.model)
  },
)

test("omitting the default effort preserves the first configured level", () => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...config, effort: ["Max", "Low", "High"] })
  const model = mutable(input)
  expect(model.request.variant).toBe("max")
  ConfigModelAPI.applyMetadata(
    model,
    input,
    { id: input.model, effort: { levels: ["low", "high", "max"], default: "high" } },
    false,
  )
  expect(model.request.variant).toBe("max")
  expect(model.variants.map((variant) => variant.id)).toEqual(["max", "low", "high"])
})

test("an explicit none default remains the disabled variant", () => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({
    ...config,
    effort: ["Low", "None", "High"],
    defaultEffort: "NONE",
  })
  const model = mutable(input)
  expect(model.request.variant).toBe("none")
  ConfigModelAPI.applyMetadata(model, input, undefined, false)
  expect(model.request.variant).toBe("none")
  expect(model.variants.find((variant) => variant.id === model.request.variant)?.body).toEqual({
    reasoning_effort: "none",
  })
})

test.each(["catalog", "endpoint"] as const)("a standalone default effort selects an available %s level", (source) => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...config, defaultEffort: "High" })
  const model = mutable(source === "catalog" ? { ...config, effort: ["low", "high"] } : config)
  ConfigModelAPI.applyMetadata(
    model,
    input,
    source === "endpoint" ? { id: input.model, effort: { levels: ["low", "high"], default: "low" } } : undefined,
    source === "catalog",
  )
  expect(model.request.variant).toBe("high")
  expect(model.thinking?.defaultLevel).toBe("high")
  expect(model.effortInfo).toEqual({ status: "known", source })
  expect(model.variants.map((variant) => variant.id)).toEqual(["low", "high"])
})

test.each(["catalog", "endpoint"] as const)("a standalone default effort rejects an unavailable %s level", (source) => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...config, defaultEffort: "Max" })
  const model = mutable(source === "catalog" ? { ...config, effort: ["low", "high"] } : config)
  expect(() =>
    ConfigModelAPI.applyMetadata(
      model,
      input,
      source === "endpoint" ? { id: input.model, effort: { levels: ["low", "high"] } } : undefined,
      source === "catalog",
    ),
  ).toThrow("defaultEffort max is not in the supported effort list")
})

test("a standalone default remains pending until discovery can validate its availability", () => {
  const input = Schema.decodeUnknownSync(ConfigModelAPI.Info)({ ...config, defaultEffort: "High" })
  const model = mutable(input)
  for (const found of [undefined, { id: input.model }, { id: input.model, effort: { levels: ["future-level"] } }]) {
    ConfigModelAPI.applyMetadata(model, input, found, false)
    expect(model.effortInfo?.status).toBe("unknown")
    expect(model.request.variant).toBe("high")
    expect(model.variants).toEqual([])
    expect(model.api.id).toBe(config.model)
  }
  ConfigModelAPI.applyMetadata(model, input, { id: input.model, effort: { levels: ["low", "high"] } }, false)
  expect(model.effortInfo?.status).toBe("known")
  expect(model.request.variant).toBe("high")
  expect(model.variants.find((variant) => variant.id === model.request.variant)?.body).toEqual({
    reasoning_effort: "high",
  })
  expect(() => ConfigModelAPI.applyMetadata(model, input, { id: input.model, reasoning: false }, false)).toThrow(
    "defaultEffort high is not in the supported effort list",
  )
})

test("custom model budgets respect explicit context and compaction headroom", () => {
  expect(ConfigModelAPI.customModel(config).limit).toEqual({ context: 65_536, output: 4_096 })
  expect(ConfigModelAPI.customModel({ ...config, contextWindow: 2_048 }).limit).toEqual({
    context: 2_048,
    output: 2_048,
  })
  expect(() => ConfigModelAPI.customModel({ ...config, autoCompactTokens: 65_536 })).toThrow("compaction headroom")
  expect(
    ConfigModelAPI.customModel({ ...config, contextWindow: 100_000, autoCompactTokens: 50_000 }).limit.context,
  ).toBe(100_000)
})

test("custom model context provenance distinguishes a local fallback from an explicit budget", () => {
  expect(ConfigModelAPI.customModel(config).contextInfo).toEqual({ source: "fallback" })
  expect(ConfigModelAPI.customModel({ ...config, contextWindow: 65_536 }).contextInfo).toEqual({ source: "config" })
})

test.each([
  { matched: false, endpoint: undefined, configured: undefined, expected: 65_536, source: "fallback" },
  { matched: true, endpoint: undefined, configured: undefined, expected: 1_048_576, source: "catalog" },
  { matched: false, endpoint: 120_000, configured: undefined, expected: 120_000, source: "endpoint" },
  { matched: true, endpoint: 120_000, configured: undefined, expected: 120_000, source: "endpoint" },
  { matched: false, endpoint: undefined, configured: 90_000, expected: 90_000, source: "config" },
  { matched: true, endpoint: undefined, configured: 90_000, expected: 90_000, source: "config" },
  { matched: false, endpoint: 120_000, configured: 90_000, expected: 90_000, source: "config" },
  { matched: true, endpoint: 120_000, configured: 90_000, expected: 90_000, source: "config" },
])("context value and provenance share precedence: %j", (fixture) => {
  const input = { ...config, contextWindow: fixture.configured }
  const model = mutable(config)
  if (fixture.matched) model.limit.context = 1_048_576
  ConfigModelAPI.applyMetadata(
    model,
    input,
    fixture.endpoint === undefined ? undefined : { id: input.model, context: fixture.endpoint },
    fixture.matched,
  )
  expect(model.limit.context).toBe(fixture.expected)
  expect(model.contextInfo).toEqual({ source: fixture.source })
  expect(model.api.id).toBe(config.model)
})

test.each([false, true])("endpoint fields without context do not relabel the window: catalog=%s", (matched) => {
  const model = mutable(config)
  if (matched) model.limit.context = 1_048_576
  ConfigModelAPI.applyMetadata(
    model,
    config,
    {
      id: config.model,
      name: "Endpoint display name",
      output: 8192,
      effort: { levels: ["high"] },
    },
    matched,
  )
  expect(model.limit.context).toBe(matched ? 1_048_576 : 65_536)
  expect(model.contextInfo).toEqual({ source: matched ? "catalog" : "fallback" })
  expect(model.effortInfo).toEqual({ source: "endpoint", status: "known" })
  expect(model.limit.output).toBe(8192)
})

test("documented effort-family inference does not claim a known context window", () => {
  const input = { ...config, catalogProvider: "deepseek", model: "deepseek-v4.1-flash" }
  const model = mutable(input)
  ConfigModelAPI.applyMetadata(model, input, { id: input.model, name: "DeepSeek V4.1 Flash" }, false)
  expect(model.effortInfo).toEqual({ source: "family", status: "known" })
  expect(model.contextInfo).toEqual({ source: "fallback" })
  expect(model.limit.context).toBe(65_536)
})

test("known catalog aliases are constrained metadata identities and preserve the configured wire ID", () => {
  for (const name of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", " DeepSeek-V4.1-Flash "]) {
    const input = { ...config, catalogProvider: "deepseek", model: name }
    expect(ConfigModelAPI.catalogAlias(input)).toBe("deepseek-flash")
    expect(String(ConfigModelAPI.customModel(input).api.id)).toBe(name.trim())
  }
  for (const name of [
    "deepseek-private",
    "deepseek-v4.2-flash",
    "deepseek-v4.1-flash-custom",
    "vendor/deepseek-v4.1-flash",
  ]) {
    expect(ConfigModelAPI.catalogAlias({ ...config, catalogProvider: "deepseek", model: name })).toBeUndefined()
  }
  expect(
    ConfigModelAPI.catalogAlias({ ...config, catalogProvider: "openai", model: "deepseek-v4.1-flash" }),
  ).toBeUndefined()
})

test("custom model empty and disabled-only efforts do not invent thinking levels", () => {
  for (const effort of [undefined, [], ["none"]] as const) {
    const model = ConfigModelAPI.customModel({ ...config, effort })
    expect(model.capabilities.reasoning).toBe(false)
    expect(model.thinking).toBeUndefined()
    expect(model.variants.map((variant) => String(variant.id))).toEqual(Array.from(effort ?? []))
    expect(model.request.variant).toBe(effort?.[0])
    expect(model.cost).toEqual([])
  }
})

test("unlisted DeepSeek V4.1 uses documented effort controls without borrowing budgets or pricing", () => {
  for (const apiFormat of ["openai_chat", "openai_responses", "anthropic_messages"] as const) {
    const input = { ...config, catalogProvider: "deepseek", model: "deepseek-v4.1-flash", apiFormat }
    const model = mutable(input)
    ConfigModelAPI.applyMetadata(model, input, undefined, false)
    expect(model.api.id).toBe(input.model)
    expect(model.effortInfo).toEqual({ status: "known", source: "family" })
    expect(model.variants.map((item) => item.id)).toEqual(["none", "low", "high", "max"])
    expect(model.request.variant).toBe("high")
    expect(model.limit).toEqual({ context: 65_536, output: 4_096 })
    expect(model.cost).toEqual([])
    expect(model.thinking?.effortMap).toEqual({})
    expect(model.variants.find((item) => item.id === "none")?.body).toEqual(
      apiFormat === "openai_responses" ? { reasoning: { effort: "none" } } : { thinking: { type: "disabled" } },
    )
  }
})

test("vendor names and vague model name substrings cannot invent effort capabilities", () => {
  for (const modelID of [
    "my-deepseek-v4.1-flash-custom",
    "deepseek-private",
    "gpt-new",
    "vendor/Case-Sensitive:Alias",
  ]) {
    const input = { ...config, catalogProvider: "deepseek", model: modelID }
    const model = mutable(input)
    ConfigModelAPI.applyMetadata(model, input, undefined, false)
    expect(model.effortInfo?.status).toBe("unknown")
    expect(model.variants).toEqual([])
    expect(model.api.id).toBe(modelID)
  }
})

test("endpoint metadata merges fields while explicit context and effort remain authoritative", () => {
  const input = { ...config, effort: ["max", "none"] as const, contextWindow: 90_000 }
  const model = mutable(input)
  ConfigModelAPI.applyMetadata(
    model,
    input,
    {
      id: input.model,
      canonicalID: "different-catalog-id",
      context: 120_000,
      output: 16_000,
      inputModalities: ["text", "image"],
      tools: false,
      reasoning: true,
      effort: { levels: ["low", "high"], default: "high" },
    },
    false,
  )
  expect(model.api.id).toBe(input.model)
  expect(model.limit).toEqual({ context: 90_000, output: 16_000 })
  expect(model.capabilities).toEqual({ tools: false, reasoning: true, input: ["text", "image"], output: ["text"] })
  expect(model.effortInfo).toEqual({ status: "known", source: "config" })
  expect(model.variants.map((item) => item.id)).toEqual(["max", "none"])
  expect(model.request.variant).toBe("max")
})

test("endpoint levels never infer a toggle, including on a recognized family", () => {
  const input = { ...config, catalogProvider: "deepseek", model: "deepseek-v4.1-flash" }
  const model = mutable(input)
  ConfigModelAPI.applyMetadata(
    model,
    input,
    { id: input.model, effort: { levels: ["low", "high", "max"], default: "max" } },
    false,
  )
  expect(model.effortInfo).toEqual({ status: "known", source: "endpoint" })
  expect(model.variants.map((item) => item.id)).toEqual(["low", "high", "max"])
  expect(model.thinking?.requiresEffort).toBe(true)
  expect(model.request.variant).toBe("max")
})

test("unknown, disabled, and unsupported are separate capabilities", () => {
  const unknown = mutable(config)
  ConfigModelAPI.applyMetadata(unknown, config, { id: config.model }, false)
  expect(unknown.effortInfo?.status).toBe("unknown")
  const unsupported = mutable(config)
  ConfigModelAPI.applyMetadata(unsupported, config, { id: config.model, reasoning: false }, false)
  expect(unsupported.effortInfo).toEqual({ status: "unsupported", source: "endpoint" })
  const disabled = mutable(config)
  ConfigModelAPI.applyMetadata(
    disabled,
    { ...config, effort: [] },
    { id: config.model, effort: { levels: ["high"] } },
    false,
  )
  expect(disabled.effortInfo).toEqual({ status: "disabled", source: "config" })
  expect(disabled.variants).toEqual([])
})

test("explicit effort subset retains catalog protocol budgets without preserving a removed default", () => {
  const model = mutable({ ...config, effort: ["low", "high"] })
  model.thinking = {
    mode: "anthropic-budget-effort",
    efforts: ["low", "high"],
    defaultLevel: "high",
    effortBudgets: { low: 1024, high: 8192 },
  }
  ConfigModelAPI.applyMetadata(model, { ...config, effort: ["low"] }, undefined, true)
  expect(model.thinking).toMatchObject({
    mode: "anthropic-budget-effort",
    efforts: ["low"],
    defaultLevel: "low",
    effortBudgets: { low: 1024, high: 8192 },
  })
  expect(model.variants.map((item) => item.id)).toEqual(["low"])
})

test("explicit endpoint reasoning false outranks contradictory levels and toggle metadata", () => {
  const model = mutable(config)
  ConfigModelAPI.applyMetadata(
    model,
    config,
    { id: config.model, reasoning: false, effort: { levels: ["high"], toggle: true } },
    false,
  )
  expect(model.effortInfo).toEqual({ status: "unsupported", source: "endpoint" })
  expect(model.capabilities.reasoning).toBe(false)
  expect(model.variants).toEqual([])
})

test("unrecognized or absent effort controls do not erase explicit reasoning capability", () => {
  for (const levels of [["future-level"], []]) {
    const model = mutable(config)
    ConfigModelAPI.applyMetadata(model, config, { id: config.model, reasoning: true, effort: { levels } }, false)
    expect(model.capabilities.reasoning).toBe(true)
    expect(model.effortInfo?.status).toBe(levels.length ? "unknown" : "unsupported")
    expect(model.variants).toEqual([])
  }
})

test("an explicit endpoint alias can identify a documented family without changing the request ID", () => {
  const input = { ...config, catalogProvider: "deepseek" }
  const model = mutable(input)
  ConfigModelAPI.applyMetadata(model, input, { id: input.model, canonicalID: "deepseek-v4.1-flash" }, false)
  expect(model.api.id).toBe(input.model)
  expect(model.effortInfo).toEqual({ status: "known", source: "family" })
  expect(model.variants.map((variant) => variant.id)).toEqual(["none", "low", "high", "max"])
})

test("endpoint effort lists retain known Anthropic protocol behavior while restricting available controls", () => {
  const input = { ...config, apiFormat: "anthropic_messages" as const }
  const model = mutable(input)
  model.thinking = { mode: "anthropic-adaptive", efforts: ["low", "high", "max"], defaultLevel: "high" }
  model.variants = ["low", "high", "max"].map((id) => ({
    id,
    headers: {},
    body: { thinking: { type: "adaptive" }, output_config: { effort: id } },
  }))
  ConfigModelAPI.applyMetadata(
    model,
    input,
    { id: input.model, effort: { levels: ["high", "max"], default: "max" } },
    true,
  )
  expect(model.effortInfo).toEqual({ status: "known", source: "endpoint" })
  expect(model.thinking).toMatchObject({ mode: "anthropic-adaptive", efforts: ["high", "max"], defaultLevel: "max" })
  expect(model.variants.map((variant) => variant.id)).toEqual(["high", "max"])
  expect(model.variants[1].body).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "max" } })
})
