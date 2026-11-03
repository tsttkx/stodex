import { describe, expect, test } from "bun:test"
import type { Model } from "@stodex-ai/sdk/v2"
import { supportedVariant } from "../src-ink/state"
import type { ModelChoice } from "../src-ink/state"

function model(variants?: Model["variants"]): ModelChoice {
  return {
    providerID: "test",
    modelID: "model",
    providerName: "Test",
    model: { variants } as Model,
  }
}

describe("supportedVariant", () => {
  test.each(["constructor", "toString", "__proto__"])(
    "ignores inherited variant %s while retaining explicitly declared names",
    (name) => {
      expect(supportedVariant(model({}), name)).toBeUndefined()
      expect(supportedVariant(model({ [name]: {} }), name)).toBe(name)
      expect(supportedVariant(model({ [name]: { disabled: true } }), name)).toBeUndefined()
    },
  )

  test("keeps a variant declared by the selected model", () => {
    expect(supportedVariant(model({ high: {} }), "high")).toBe("high")
  })

  test("retains a stale explicit effort so admission reports it instead of silently selecting a default", () => {
    expect(supportedVariant(model({ low: {} }), "high")).toBe("high")
    expect(supportedVariant(model(undefined), "high")).toBe("high")
    expect(supportedVariant(model({ high: { disabled: true } }), "high")).toBe("high")
    expect(supportedVariant(model({ low: {}, high: {} }), "max")).toBe("max")
  })

  test("keeps the explicit model default selection", () => {
    expect(supportedVariant(model(undefined), "default")).toBe("default")
  })

  test("keeps saved effort spelling while the execution layer resolves documented aliases", () => {
    const selected = model({ low: {}, high: {}, max: {} })
    selected.model.capabilities = { ...selected.model.capabilities, reasoning: true }
    selected.model.thinking = { mode: "effort", efforts: ["low", "high", "max"], effortMap: { xhigh: "high" } }
    expect(supportedVariant(selected, "xhigh")).toBe("xhigh")
  })
})
