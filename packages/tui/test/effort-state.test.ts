import { describe, expect, test } from "bun:test"
import type { Model } from "@opencode-ai/sdk/v2"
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

  test("clears a stale variant after switching models", () => {
    expect(supportedVariant(model({ low: {} }), "high")).toBeUndefined()
    expect(supportedVariant(model(undefined), "high")).toBeUndefined()
    expect(supportedVariant(model({ high: { disabled: true } }), "high")).toBeUndefined()
  })

  test("keeps the explicit model default selection", () => {
    expect(supportedVariant(model(undefined), "default")).toBe("default")
  })
})
