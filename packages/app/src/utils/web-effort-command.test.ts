import { describe, expect, test } from "bun:test"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import { resolveWebEffort } from "./web-effort-command"

const model = {
  capabilities: { reasoning: true },
  variants: { low: {}, medium: {}, high: {}, max: { disabled: true } },
  options: { reasoningEffort: "medium" },
}

describe("Web effort CLI semantics", () => {
  test("online effort aliases, help, and validation share the current catalog", () => {
    const catalog = {
      capabilities: { reasoning: true },
      variants: { low: {}, high: {}, max: {} },
      thinking: {
        mode: "effort" as const,
        efforts: ["low", "high", "max"] as const,
        defaultLevel: "high" as const,
        effortMap: { minimal: "low", medium: "high", xhigh: "high", ultra: "max" },
      },
    }
    for (const [requested, variant] of Object.entries({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "high",
      max: "max",
      ultra: "max",
    })) {
      expect(resolveWebEffort(catalog, undefined, undefined, requested)).toMatchObject({ type: "set", variant })
    }
    expect(resolveWebEffort(catalog, undefined, undefined, "help")).toMatchObject({
      message: "Usage: /effort [low|high|max|auto]\n\nauto: Use the default effort level for your model",
    })
    expect(
      resolveWebEffort(
        { ...catalog, variants: { ...catalog.variants, max: { disabled: true } } },
        "high",
        undefined,
        "ultra",
      ),
    ).toMatchObject({ type: "error" })
    expect(resolveWebEffort(catalog, undefined, undefined, "constructor")).toMatchObject({ type: "error" })
    expect(resolveWebEffort(model, "max", undefined, "current")).toMatchObject({ message: "Current effort level: max" })
  })

  test("query and picker use configured provider/model defaults", () => {
    expect(resolveWebEffort(model, undefined, undefined, "")).toEqual({ type: "picker", current: "medium" })
    expect(resolveWebEffort(model, "low", undefined, "CURRENT")).toEqual({
      type: "message",
      message: "Current effort level: low",
    })
    expect(
      ModelEffort.displayedEffort({ ...model, options: {} }, undefined, { body: { reasoning: { effort: "high" } } }),
    ).toBe("high")
  })
  test("sets only actual non-disabled model variants and accepts CLI aliases", () => {
    expect(resolveWebEffort(model, undefined, undefined, " HIGH ")).toMatchObject({ type: "set", variant: "high" })
    expect(resolveWebEffort(model, undefined, undefined, "max")).toMatchObject({ type: "error" })
    expect(resolveWebEffort(model, undefined, undefined, "not-a-level")).toMatchObject({ type: "error" })
    expect(resolveWebEffort(model, "high", undefined, "unset")).toMatchObject({
      type: "set",
      variant: undefined,
      message: "Effort level reset to model default: medium",
    })
    expect(resolveWebEffort(model, undefined, undefined, "--help")).toMatchObject({ type: "message" })
  })
  test("OMP thinking metadata and unsupported models retain CLI display semantics", () => {
    expect(ModelEffort.displayedEffort({ capabilities: { reasoning: false }, variants: {} }, undefined)).toBeUndefined()
    expect(resolveWebEffort(undefined, undefined, undefined, "status")).toMatchObject({
      message: "Effort not supported",
    })
    expect(
      ModelEffort.displayedEffort(
        { ...model, options: {}, thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" } },
        undefined,
      ),
    ).toBe("low")
  })
})
