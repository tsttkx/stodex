import { expect, test } from "bun:test"
import path from "node:path"
import {
  defaultClaudeExportFilename,
  ensureClaudeTextFilename,
  extractClaudeFirstPrompt,
  exportPathForDirectory,
  renderClaudeMessagesToPlainText,
  sanitizeClaudeFilename,
} from "../src-ink/claude-export"

test.each([
  ["parent.dir/conversation", "parent.dir/conversation.txt"],
  ["parent.dir/nested/conversation", "parent.dir/nested/conversation.txt"],
  ["parent.dir\\conversation", "parent.dir\\conversation.txt"],
  ["parent.dir/conversation.md", "parent.dir/conversation.txt"],
  ["conversation", "conversation.txt"],
  ["conversation.txt", "conversation.txt"],
  ["", "conversation.txt"],
])("Claude export keeps the parent path for %s", (filename, expected) => {
  expect(ensureClaudeTextFilename(filename)).toBe(expected)
})

test("Claude export respects an absolute destination outside the current directory", () => {
  const directory = path.resolve("workspace")
  const destination = path.resolve("exports", "conversation.txt")
  expect(exportPathForDirectory(directory, destination)).toBe(destination)
  expect(exportPathForDirectory(directory, "conversation.md")).toBe(path.join(directory, "conversation.txt"))
})

test("Claude export derives and sanitizes the first prompt filename", () => {
  const messages = [
    {
      info: { id: "u1", role: "user", time: { created: 1 } },
      parts: [{ type: "text", text: "Fix the API: now\nsecond line" }],
    },
  ]
  expect(extractClaudeFirstPrompt(messages as never[])).toBe("Fix the API: now")
  expect(sanitizeClaudeFilename("Fix the API: now")).toBe("fix-the-api-now")
  expect(defaultClaudeExportFilename(messages as never[], new Date(2026, 0, 2, 3, 4, 5))).toBe(
    "2026-01-02-030405-fix-the-api-now.txt",
  )
})

test("Claude export renders projected user and assistant parts as plain text", () => {
  const messages = [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "hello" }] },
    {
      info: { id: "a1", role: "assistant", time: { created: 2 } },
      parts: [
        { type: "text", text: "world" },
        { type: "tool", id: "t1", tool: "read" },
      ],
    },
  ]
  expect(renderClaudeMessagesToPlainText(messages as never[])).toBe("User:\nhello\n\nAssistant:\nworld\n[Tool: read]")
  expect(ensureClaudeTextFilename("notes.md")).toBe("notes.txt")
})
