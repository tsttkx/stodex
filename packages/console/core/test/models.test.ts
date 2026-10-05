import { afterAll, beforeAll, expect, mock, test } from "bun:test"

let json = ""
let ZenData: typeof import("../src/model").ZenData

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [
        `ZEN_MODELS${index + 1}`,
        {
          get value() {
            return index === 0 ? json : ""
          },
        },
      ]),
    ),
  }))
  ZenData = (await import("../src/model")).ZenData
})
afterAll(() => mock.restore())

function configure(
  keys: Record<string, string | Record<string, string>>,
  providers: { id: string; weight?: number }[],
  trialProvider?: string,
) {
  const model = {
    name: "Fixture",
    cost: { input: 0, output: 0 },
    providers: providers.map((provider) => ({ ...provider, model: "fixture-model" })),
    trialProvider,
  }
  json = JSON.stringify({
    zenModels: { fixture: model },
    liteModels: { fixture: [{ ...model, formatFilter: "oa-compat" }] },
    providers: Object.fromEntries(
      Object.entries(keys).map(([id, apiKey]) => [id, { api: "http://localhost", apiKey }]),
    ),
  })
}

test.each(["full", "lite"] as const)("expands a single named API key in %s models", (list) => {
  configure({ first: { one: "key-one" } }, [{ id: "first" }], "first")
  const result = ZenData.list(list)
  const model = Array.isArray(result.models.fixture) ? result.models.fixture[0] : result.models.fixture
  expect(model.providers.map((provider) => provider.id)).toEqual(["first.one"])
  expect(model.trialProvider).toEqual(["first.one"])
  expect(result.providers[model.providers[0].id].apiKey).toBe("key-one")
})

test("expands every composite provider and preserves total routing weights", () => {
  configure(
    { first: { a: "a", b: "b" }, second: { x: "x", y: "y", z: "z" }, plain: "p" },
    [
      { id: "first", weight: 2 },
      { id: "second", weight: 3 },
      { id: "plain", weight: 5 },
    ],
    "second",
  )
  const result = ZenData.list("full")
  const model = result.models.fixture
  if (Array.isArray(model)) throw new Error("Unexpected model variants")
  expect(model.providers.map((provider) => provider.id)).toEqual([
    "first.a",
    "first.b",
    "second.x",
    "second.y",
    "second.z",
    "plain",
  ])
  expect(model.providers.every((provider) => Object.hasOwn(result.providers, provider.id))).toBe(true)
  const weights = ["first", "second", "plain"].map((id) =>
    model.providers
      .filter((provider) => provider.id === id || provider.id.startsWith(id + "."))
      .reduce((total, provider) => total + provider.weight, 0),
  )
  expect(weights[1] / weights[0]).toBe(1.5)
  expect(weights[2] / weights[0]).toBe(2.5)
  expect(model.trialProvider).toEqual(["second.x", "second.y", "second.z"])
})

test("keeps existing single composite integer weights unchanged", () => {
  configure({ first: { a: "a", b: "b" }, plain: "p" }, [
    { id: "first", weight: 3 },
    { id: "plain", weight: 2 },
  ])
  const model = ZenData.list("full").models.fixture
  if (Array.isArray(model)) throw new Error("Unexpected model variants")
  expect(model.providers.map((provider) => [provider.id, provider.weight])).toEqual([
    ["first.a", 3],
    ["first.b", 3],
    ["plain", 4],
  ])
})

test("rejects an empty key group before it can produce an unusable provider", () => {
  configure({ first: {} }, [{ id: "first" }])
  expect(() => ZenData.validate(JSON.parse(json))).toThrow()
})

test.each([-1, 0.5])("rejects invalid discrete routing weight %s during configuration validation", (weight) => {
  configure({ first: "key" }, [{ id: "first", weight }])
  expect(() => ZenData.validate(JSON.parse(json))).toThrow()
})
