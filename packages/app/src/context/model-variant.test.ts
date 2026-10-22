import { describe, expect, test } from "bun:test"
import { cycleModelVariant, getConfiguredAgentVariant, resolveModelVariant } from "./model-variant"

describe("model variant", () => {
  test("preserves unsupported explicit effort for validation instead of silently defaulting", () => {
    expect(resolveModelVariant({ variants: ["low", "high"], selected: "max", configured: "low" })).toBe("max")
    expect(resolveModelVariant({ variants: ["low", "high"], selected: undefined, configured: "max" })).toBe("max")
    expect(
      getConfiguredAgentVariant({
        agent: { model: { providerID: "custom", modelID: "model" }, variant: "max" },
        model: { providerID: "custom", modelID: "model", variants: { low: {}, high: {} } },
      }),
    ).toBe("max")
  })

  test("uses catalog aliases without guessing from a model name or dropping the selection", () => {
    const model = {
      capabilities: { reasoning: true },
      variants: { low: {}, high: {}, max: {} },
      thinking: {
        mode: "effort" as const,
        efforts: ["low", "high", "max"] as const,
        defaultLevel: "high" as const,
        effortMap: { xhigh: "high", ultra: "max" },
      },
    }
    expect(resolveModelVariant({ variants: [], selected: "ultra", configured: "low", model })).toBe("max")
    expect(resolveModelVariant({ variants: [], selected: "xhigh", configured: "low", model })).toBe("high")
    expect(resolveModelVariant({ variants: [], selected: null, configured: "max", model })).toBeUndefined()
  })

  test("resolves configured agent variant when model matches", () => {
    const value = getConfiguredAgentVariant({
      agent: {
        model: { providerID: "openai", modelID: "gpt-5.2" },
        variant: "xhigh",
      },
      model: {
        providerID: "openai",
        modelID: "gpt-5.2",
        variants: { low: {}, high: {}, xhigh: {} },
      },
    })

    expect(value).toBe("xhigh")
  })

  test("ignores configured variant when model does not match", () => {
    const value = getConfiguredAgentVariant({
      agent: {
        model: { providerID: "openai", modelID: "gpt-5.2" },
        variant: "xhigh",
      },
      model: {
        providerID: "anthropic",
        modelID: "claude-sonnet-4",
        variants: { low: {}, high: {}, xhigh: {} },
      },
    })

    expect(value).toBeUndefined()
  })

  test("prefers selected variant over configured variant", () => {
    const value = resolveModelVariant({
      variants: ["low", "high", "xhigh"],
      selected: "high",
      configured: "xhigh",
    })

    expect(value).toBe("high")
  })

  test("lets an explicit default override the configured variant", () => {
    const value = resolveModelVariant({
      variants: ["low", "high", "xhigh"],
      selected: null,
      configured: "xhigh",
    })

    expect(value).toBeUndefined()
  })

  test("cycles from configured variant to next", () => {
    const value = cycleModelVariant({
      variants: ["low", "high", "xhigh"],
      selected: undefined,
      configured: "high",
    })

    expect(value).toBe("xhigh")
  })

  test("wraps from configured last variant to first", () => {
    const value = cycleModelVariant({
      variants: ["low", "high", "xhigh"],
      selected: undefined,
      configured: "xhigh",
    })

    expect(value).toBe("low")
  })

  test("cycles from an explicit default to the first variant", () => {
    const value = cycleModelVariant({
      variants: ["low", "high", "xhigh"],
      selected: null,
      configured: "xhigh",
    })

    expect(value).toBe("low")
  })
})
