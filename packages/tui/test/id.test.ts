import { expect, test } from "bun:test"
import { Identifier } from "../src-ink/id"

test("ascending UI IDs preserve server-compatible prefixes and ordering", () => {
  const firstMessage = Identifier.ascending("message")
  const secondMessage = Identifier.ascending("message")

  expect(firstMessage).toStartWith("msg_")
  expect(secondMessage).toStartWith("msg_")
  expect(firstMessage < secondMessage).toBe(true)
  expect(Identifier.ascending("part")).toStartWith("prt_")
})
