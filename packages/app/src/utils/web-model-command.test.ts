import { describe, expect, test } from "bun:test"
import { parseWebModelCommand, resolveWebModel } from "./web-model-command"

const models = [
  { id: "luna", name: "Luna Fast", provider: { id: "first" } },
  { id: "luna", name: "Luna Local", provider: { id: "local" } },
  { id: "vendor/large", name: "Large Reasoning Model", provider: { id: "local" } },
]

describe("Web model command uses CLI matching", () => {
  test("both aliases preserve spaced names and reject unrelated commands", () => {
    expect(parseWebModelCommand(" /models  Large Reasoning Model ")).toEqual({ arguments: "Large Reasoning Model" })
    expect(parseWebModelCommand("/MODEL")).toEqual({ arguments: "" })
    expect(parseWebModelCommand("/modelfoo luna")).toBeUndefined()
    expect(parseWebModelCommand("please /model luna")).toBeUndefined()
  })
  test("qualified IDs disambiguate providers while short IDs retain CLI catalog order", () => {
    expect(resolveWebModel(models, "luna")).toEqual({ selection: { providerID: "first", modelID: "luna" } })
    expect(resolveWebModel(models, "local/luna")).toEqual({ selection: { providerID: "local", modelID: "luna" } })
    expect(resolveWebModel(models, "vendor/large")).toEqual({ selection: { providerID: "local", modelID: "vendor/large" } })
    expect(resolveWebModel(models, "local/vendor/large")).toEqual({ selection: { providerID: "local", modelID: "vendor/large" } })
  })
  test("display names ignore case but IDs preserve it, and default clears the explicit choice", () => {
    expect(resolveWebModel(models, "large REASONING model")).toEqual({ selection: { providerID: "local", modelID: "vendor/large" } })
    expect(resolveWebModel(models, "LUNA").error).toBe("Model 'LUNA' is not available")
    expect(resolveWebModel(models, "default")).toEqual({ selection: undefined })
    expect(resolveWebModel([], "missing").error).toBe("Model 'missing' is not available")
  })
})
