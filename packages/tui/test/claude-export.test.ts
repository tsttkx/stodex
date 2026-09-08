import { expect, test } from "bun:test"
import {
  defaultClaudeExportFilename,
  ensureClaudeTextFilename,
  extractClaudeFirstPrompt,
  renderClaudeMessagesToPlainText,
  sanitizeClaudeFilename,
} from "../src-ink/claude-export"

test("Claude export derives and sanitizes the first prompt filename", () => {
  const messages = [{ info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Fix the API: now\nsecond line" }] }]
  expect(extractClaudeFirstPrompt(messages as never[])).toBe("Fix the API: now")
  expect(sanitizeClaudeFilename("Fix the API: now")).toBe("fix-the-api-now")
  expect(defaultClaudeExportFilename(messages as never[], new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02-030405-fix-the-api-now.txt")
})

test("Claude export renders projected user and assistant parts as plain text", () => {
  const messages = [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "hello" }] },
    { info: { id: "a1", role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "world" }, { type: "tool", id: "t1", tool: "read" }] },
  ]
  expect(renderClaudeMessagesToPlainText(messages as never[])).toBe("User:\nhello\n\nAssistant:\nworld\n[Tool: read]")
  expect(ensureClaudeTextFilename("notes.md")).toBe("notes.txt")
})
