import { expect, test } from "bun:test"
import { ConfigParse } from "../../src/config/parse"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { InvalidError, JsonError } from "@opencode-ai/core/v1/config/error"

test("JSONC preserves literal prototype keys alongside comments and trailing commas", () => {
  const parsed = ConfigParse.jsonc(
    `{
    // A provider name is data.
    "provider": { "__proto__": { "models": { "constructor": { "name": "Literal" }, }, }, },
  }`,
    "literal.jsonc",
  )
  const config = ConfigParse.schema(ConfigV1.Info, parsed, "literal.jsonc")
  expect(Object.keys(config.provider ?? {})).toEqual(["__proto__"])
  expect(config.provider?.["__proto__"]?.models?.constructor?.name).toBe("Literal")
})

test("JSONC prototype keys cannot supply inherited configuration fields", () => {
  const parsed = ConfigParse.jsonc('{"__proto__":{"model":"inherited/model"}}', "inherited.jsonc")
  expect(parsed).not.toHaveProperty("model")
  expect(Object.hasOwn(parsed as object, "__proto__")).toBe(true)
  expect(() => ConfigParse.schema(ConfigV1.Info, parsed, "inherited.jsonc")).toThrow(InvalidError)
})

test("JSONC keeps arrays, nulls and scalar values intact", () => {
  expect(ConfigParse.jsonc('[null, false, 0, "", {"__proto__": 7},]', "values.jsonc")).toEqual([
    null,
    false,
    0,
    "",
    JSON.parse('{"__proto__":7}'),
  ])
  expect(ConfigParse.jsonc("null", "null.jsonc")).toBeNull()
  expect(ConfigParse.jsonc('"value"', "string.jsonc")).toBe("value")
})

test("JSONC rejects malformed and empty documents", () => {
  expect(() => ConfigParse.jsonc('{"model":', "broken.jsonc")).toThrow(JsonError)
  expect(() => ConfigParse.jsonc("// empty", "empty.jsonc")).toThrow(JsonError)
})
