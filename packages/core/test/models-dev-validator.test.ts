import { expect, test } from "bun:test"
import { Schema } from "effect"
import { catalogDocument } from "../script/models-dev-validator-schema"
import { Catalog } from "../src/models-dev/schema"
import { isCatalog, schemaHash } from "../src/models-dev/validator.js"
import { Hash } from "../src/util/hash"

const fixture = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_KEY"],
    api: "https://example.test",
    npm: "example",
    models: {
      one: {
        id: "one",
        name: "One",
        family: "example",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: [null, "high"] },
          { type: "budget_tokens", min: 1, max: 100 },
        ],
        interleaved: { field: "reasoning_content" },
        cost: {
          input: 1,
          output: 2,
          cache_read: 3,
          cache_write: 4,
          tiers: [{ input: 1, output: 2, cache_read: 3, cache_write: 4, tier: { type: "context", size: 1000 } }],
          context_over_200k: { input: 1, output: 2, cache_read: 3, cache_write: 4 },
        },
        limit: { context: 10000, input: 9000, output: 1000 },
        modalities: { input: ["text", "image"], output: ["text"] },
        experimental: {
          modes: {
            fast: {
              cost: { input: 1, output: 2 },
              provider: {
                body: { nested: [null, true, "text", 4, { effort: "high" }] },
                headers: { custom: "header" },
              },
            },
          },
        },
        status: "beta",
        provider: { npm: "example", api: "https://example.test" },
        extension: { future: [null, true, 42] },
      },
    },
    extension: "preserved",
  },
}

test("the generated catalog validator matches the current source schema", () => {
  expect(schemaHash).toBe(Hash.sha256(JSON.stringify(catalogDocument())))
})

test("the generated guard agrees with Effect for nested fields, optional nulls, unions, and non-finite numbers", () => {
  const original = Schema.is(Catalog)
  expect(original(fixture)).toBe(true)
  expect(isCatalog(fixture)).toBe(true)
  const paths: string[][] = []
  const visit = (value: unknown, path: string[]) => {
    paths.push(path)
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key])
    }
  }
  visit(fixture, [])
  for (const path of paths) {
    for (const replacement of [null, undefined, {}, [], true, "invalid", 7, Infinity, -Infinity, NaN]) {
      const value: unknown = path.length === 0 ? replacement : structuredClone(fixture)
      if (path.length) {
        const target = path
          .slice(0, -1)
          .reduce((value, key) => value[key] as Record<string, unknown>, value as Record<string, unknown>)
        target[path.at(-1)!] = replacement
      }
      expect(isCatalog(value), `${path.join(".")} = ${String(replacement)}`).toBe(original(value))
    }
  }
})

test("the generated validator preserves extension metadata and rejects overflowing JSON numbers", () => {
  const input = JSON.parse(JSON.stringify(fixture))
  const before = JSON.stringify(input)
  expect(isCatalog(input)).toBe(true)
  expect(JSON.stringify(input)).toBe(before)
  for (const field of ["context", "input", "output"]) {
    const input = JSON.parse(
      JSON.stringify(fixture).replace(
        `"${field}":${fixture.acme.models.one.limit[field as keyof typeof fixture.acme.models.one.limit]}`,
        `"${field}":1e999`,
      ),
    )
    expect(Schema.is(Catalog)(input)).toBe(false)
    expect(isCatalog(input)).toBe(false)
  }
})
