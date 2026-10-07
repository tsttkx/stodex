import { describe, expect, test } from "bun:test"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import { resolveWebEffort } from "./web-effort-command"

const model = {
  capabilities: { reasoning: true },
  variants: { low: {}, medium: {}, high: {}, max: { disabled: true } },
  options: { reasoningEffort: "medium" },
}

describe("Web effort CLI semantics", () => {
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
        { ...model, thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" } },
        undefined,
      ),
    ).toBe("low")
  })
})
