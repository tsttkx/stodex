import { expect, test } from "bun:test"
import type { Model } from "@opencode-ai/sdk/v2"
import { displayedEffort, switchedEffort, modelEffortLevels } from "../src-ink/effort-display"
import type { ModelChoice } from "../src-ink/state"

function model(variants: Model["variants"], options?: Model["options"]): ModelChoice {
  return { providerID: "test", modelID: "model", providerName: "Test", model: { variants, options } as Model }
}

test("effort display follows Claude's named default fallback without changing explicit variants", () => {
  const choice = model({ low: {}, high: {}, xhigh: {} })
  expect(displayedEffort(choice, undefined)).toBe("high")
  expect(displayedEffort(choice, "default")).toBe("high")
  expect(displayedEffort(choice, "high")).toBe("high")
  expect(displayedEffort(choice, "xhigh")).toBe("xhigh")
  expect(displayedEffort(choice, "max")).toBe("high")
})

test("effort display rejects disabled choices and omits models without effort", () => {
  expect(displayedEffort(model({ low: {}, high: { disabled: true } }, { reasoningEffort: "high" }), undefined)).toBe(
    "low",
  )
  expect(displayedEffort(model({ low: {} }, { reasoning: { effort: "max" } }), undefined)).toBe("low")
  expect(displayedEffort(model({ low: {}, high: { disabled: true } }), "high")).toBe("low")
  expect(displayedEffort(model({ high: { disabled: true } }), "high")).toBeUndefined()
  expect(displayedEffort(model({}), "high")).toBeUndefined()
  expect(displayedEffort(undefined, "high")).toBeUndefined()
})

test.each([
  { reasoningEffort: "medium" },
  { reasoning: { effort: "medium" } },
  { reasoning_effort: "medium" },
  { output_config: { effort: "medium" } },
  { outputConfig: { effort: "medium" } },
  { effort: "medium" },
])("model defaults lowered into V2 requests take precedence over the high fallback: %j", (options) => {
  const choice = model({ low: {}, medium: {}, high: {} }, options)
  expect(displayedEffort(choice, undefined)).toBe("medium")
  expect(displayedEffort(choice, "default")).toBe("medium")
  expect(displayedEffort(choice, "high")).toBe("high")
})

test("provider request defaults are inherited with V2's shallow model override", () => {
  const provider = { body: { reasoning: { effort: "low" } } }
  expect(displayedEffort(model({ low: {}, high: {} }), undefined, provider)).toBe("low")
  expect(displayedEffort(model({ low: {}, high: {} }, { reasoningEffort: "high" }), undefined, provider)).toBe("high")
  expect(displayedEffort(model({ low: {}, high: {} }, { reasoning: { summary: "auto" } }), undefined, provider)).toBe(
    "high",
  )
  expect(displayedEffort(model({ high: {} }), undefined, { reasoningEffort: "low" })).toBe("high")
})

test("OMP catalog defaults, clamping and explicit configuration agree after model selection", () => {
  const choice = model({ low: {}, medium: {}, high: {}, max: {} })
  choice.model.capabilities = { ...choice.model.capabilities, reasoning: true }
  choice.model.thinking = {
    mode: "anthropic-adaptive",
    efforts: ["low", "medium", "high", "max"],
    defaultLevel: "medium",
  }
  expect(displayedEffort(choice, undefined)).toBe("medium")
  expect(displayedEffort(choice, "xhigh")).toBe("high")
  expect(switchedEffort(choice, "max")).toBe("medium")
  choice.model.options = { effort: "low" }
  expect(displayedEffort(choice, undefined)).toBe("low")
  expect(switchedEffort(choice, "max")).toBe("low")
})

test("OMP mandatory thinking omits none and resolves stale off selections", () => {
  const choice = model({ low: {}, medium: {}, xhigh: {} })
  choice.model.capabilities = { ...choice.model.capabilities, reasoning: true }
  choice.model.thinking = { mode: "effort", efforts: ["low", "medium", "xhigh"], requiresEffort: true }
  expect(modelEffortLevels(choice)).toEqual(["low", "medium", "xhigh"])
  expect(displayedEffort(choice, "none")).toBe("low")
})
