import { beforeAll, expect, mock, test } from "bun:test"

let catalog: typeof import("./routes/model-catalog")

beforeAll(async () => {
  mock.module("@solidjs/router", () => ({ query: <T>(fn: T) => fn }))
  catalog = await import("./routes/model-catalog")
})

test("custom lab names matching inherited properties have text labels", () => {
  expect(catalog.formatCatalogLabName("constructor")).toBe("Constructor")
})

test("custom lab lookup respects literal identifiers", () => {
  const lab = { id: "constructor", name: "Constructor", models: [] }
  expect(catalog.findModelCatalogLab({ models: [], labs: [lab] }, "constructor")).toBe(lab)
})

test("known lab names and aliases continue to resolve", () => {
  const lab = { id: "moonshotai", name: "Moonshot", models: [] }
  expect(catalog.formatCatalogLabName("openai")).toBe("OpenAI")
  expect(catalog.findModelCatalogLab({ models: [], labs: [lab] }, "moonshot")).toBe(lab)
})

test("explicit lab lookup does not select another lab's namesake model", () => {
  const first: import("./routes/model-catalog").ModelCatalogEntry = {
    id: "first/shared", lab: "first", slug: "shared", name: "Shared",
    modalities: { input: [], output: [] }, openWeights: false, reasoning: false,
    toolCall: false, attachment: false, temperature: false, weights: [], benchmarks: [],
  }
  const second = { ...first, id: "second/shared", lab: "second" }
  const data = { models: [first, second], labs: [] }
  expect(catalog.findModelCatalogEntry(data, "shared", "missing")).toBeUndefined()
  expect(catalog.findModelCatalogEntry(data, "shared", "second")).toBe(second)
  expect(catalog.findModelCatalogEntry(data, "shared")).toBe(first)
  expect(catalog.findModelCatalogEntry(data, "second/shared")).toBe(second)
})
