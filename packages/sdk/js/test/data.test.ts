import { expect, test } from "bun:test"
import { message } from "../src/v2/data"

test("user messages have unique ordered IDs and correctly linked parts", () => {
  const input = {
    sessionID: "ses_test",
    agent: "general",
    model: { providerID: "test", modelID: "test" },
    parts: [{ type: "text" as const, text: "first" }, { type: "text" as const, text: "second" }],
  }
  const first = message.user(input)
  const second = message.user(input)
  expect(first.info.id).toMatch(/^msg_[0-9a-f]{12}[A-Za-z0-9]{14}$/)
  expect(first.info.id < second.info.id).toBe(true)
  expect(new Set([...first.parts, ...second.parts].map((part) => part.id)).size).toBe(4)
  for (const result of [first, second]) {
    expect(result.parts.map((part) => part.type === "text" && part.text)).toEqual(["first", "second"])
    for (const part of result.parts) {
      expect(part.id).toMatch(/^prt_[0-9a-f]{12}[A-Za-z0-9]{14}$/)
      expect(part.messageID).toBe(result.info.id)
      expect(part.sessionID).toBe(input.sessionID)
    }
  }
  expect(input.parts[0]).toEqual({ type: "text", text: "first" })
})
