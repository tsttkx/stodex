import { expect, test } from "bun:test"
import { claudeCopyFileExtension, collectRecentClaudeAssistantTexts, extractClaudeCodeBlocks, selectClaudeCopyText } from "../src-ink/claude-copy"

const messages = [
  { info: { id: "a1", role: "assistant", time: { created: 1 } }, parts: [{ type: "text", text: "first" }] },
  { info: { id: "u1", role: "user", time: { created: 2 } }, parts: [{ type: "text", text: "prompt" }] },
  { info: { id: "a2", role: "assistant", time: { created: 3 } }, parts: [{ type: "text", text: "latest" }] },
]

test("Claude copy selects latest assistant text and numbered lookback", () => {
  expect(collectRecentClaudeAssistantTexts(messages as never[])).toEqual(["latest", "first"])
  expect(selectClaudeCopyText(messages as never[]).text).toBe("latest")
  expect(selectClaudeCopyText(messages as never[], "2").text).toBe("first")
  expect(selectClaudeCopyText(messages as never[], "3")).toEqual({ error: "Only 2 assistant messages available to copy" })
})

test("Claude copy exposes full response and sanitized code blocks", () => {
  expect(extractClaudeCodeBlocks("before\n```ts\nconst x = 1\n```\nafter")).toEqual([{ code: "const x = 1", lang: "ts" }])
  expect(claudeCopyFileExtension("../../etc/passwd")).toBe(".etcpasswd")
  expect(claudeCopyFileExtension("plaintext")).toBe(".txt")
})
