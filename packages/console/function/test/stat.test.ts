/// <reference types="bun" />
import { expect, mock, test } from "bun:test"

mock.module("@opencode-ai/console-resource", () => ({ Resource: {} }))
const { default: stat } = await import("../src/stat")

test.each(["{", "null", "[]", "42", '"text"', "{}", '{"ids":null}', '{"ids":"id"}', '{"ids":[1]}'])(
  "rejects malformed stat requests before accessing the database: %s",
  async (body) => {
    const response = await stat.fetch(new Request("http://localhost/stat", { method: "POST", body }))
    expect(response.status).toBe(400)
  },
)

test("returns an empty stat result without accessing the database", async () => {
  const response = await stat.fetch(
    new Request("http://localhost/stat", {
      method: "POST",
      body: JSON.stringify({ ids: [] }),
    }),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({})
})

test("rejects unsupported stat request methods", async () => {
  expect((await stat.fetch(new Request("http://localhost/stat"))).status).toBe(405)
})
