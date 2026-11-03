import { describe, expect, test } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@stodex-ai/llm"
import { SessionMemoryCompaction } from "@stodex-ai/core/session/runner/session-memory-compaction"

describe("Claude Session Memory compaction", () => {
  test("does not discard history without a verified coverage cursor", () => {
    const messages = [
      Message.make({ id: "old-task", role: "user", content: "Build the old resource platform" }),
      Message.make({ id: "new-task", role: "user", content: "Build an order and inventory system instead" }),
    ]
    expect(SessionMemoryCompaction.prepare({ messages })).toBeUndefined()
    expect(SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "missing" })).toBeUndefined()
  })

  test("starts after the summarized cursor when the recent range meets Claude's minimums", () => {
    const messages = Array.from({ length: 10 }, (_, index) =>
      Message.make({
        id: `message-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        content: `message ${index} ${"x".repeat(9_000)}`,
      }),
    )

    expect(SessionMemoryCompaction.calculateMessagesToKeepIndex(messages, 4)).toBe(5)
    expect(
      SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "message-4" })?.map((message) => message.id),
    ).toEqual(["message-5", "message-6", "message-7", "message-8", "message-9"])
  })

  test("expands backward to preserve tool-call results and same-id reasoning boundaries", () => {
    const messages = [
      Message.make({ id: "assistant-round", role: "assistant", content: { type: "reasoning", text: "reason" } }),
      Message.make({
        id: "assistant-round",
        role: "assistant",
        content: ToolCallPart.make({ id: "tool-1", name: "read", input: { path: "file.ts" } }),
      }),
      Message.tool(ToolResultPart.make({ id: "tool-1", name: "read", result: { type: "text", value: "content" } })),
      Message.user("continue"),
    ]

    expect(SessionMemoryCompaction.adjustIndexToPreserveAPIInvariants(messages, 2)).toBe(0)
  })

  test("does not expand across an older compact boundary", () => {
    const messages = [
      Message.user("old"),
      Message.make({ role: "user", content: "summary", metadata: { compaction: { transcriptPath: "x" } } }),
      Message.user("recent"),
    ]

    expect(SessionMemoryCompaction.calculateMessagesToKeepIndex(messages, 2)).toBe(2)
  })

  test("requires a model summary before removing an uncovered web result", () => {
    const messages = [
      Message.make({ id: "covered", role: "user", content: "Keep the exact source URL and unresolved question" }),
      Message.make({
        role: "assistant",
        content: ToolCallPart.make({ id: "fetch", name: "webfetch", input: { url: "https://example.com/source" } }),
      }),
      Message.tool(
        ToolResultPart.make({
          id: "fetch",
          name: "webfetch",
          result: { type: "text", value: "navigation ".repeat(25_000) + "FINAL FINDING: only two cases match" },
        }),
      ),
    ]
    expect(SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "covered" })).toBeUndefined()
    expect(JSON.stringify(messages)).toContain("FINAL FINDING")
  })

  test("clears only covered tool bodies while retaining the current user request and tool pairing", () => {
    const messages = [
      Message.user("Do not change the model or effort; the investigation is unfinished"),
      Message.make({
        id: "turn",
        role: "assistant",
        content: ToolCallPart.make({ id: "fetch", name: "webfetch", input: { url: "https://example.com/source" } }),
      }),
      Message.make({
        id: "turn",
        role: "tool",
        content: ToolResultPart.make({
          id: "fetch",
          name: "webfetch",
          result: { type: "text", value: "REDUNDANT PAGE ".repeat(20_000) },
        }),
      }),
      Message.user("Next, verify the second case without deleting the first result"),
    ]
    const recent = SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "turn" })
    expect(recent).toBeDefined()
    expect(JSON.stringify(recent)).not.toContain("REDUNDANT PAGE")
    expect(JSON.stringify(recent)).toContain("Do not change the model or effort")
    expect(JSON.stringify(recent)).toContain("Next, verify the second case")
    expect(JSON.stringify(recent)).toContain("https://example.com/source")
    expect(
      recent
        ?.flatMap((message) => message.content)
        .filter((part) => part.type === "tool-call" || part.type === "tool-result")
        .map((part) => part.id),
    ).toEqual(["fetch", "fetch"])
    expect(JSON.stringify(messages)).toContain("REDUNDANT PAGE")
  })

  test("falls back instead of truncating a large unsummarized user request", () => {
    const messages = [
      Message.make({ id: "covered", role: "user", content: "Previous request" }),
      Message.user("Required context ".repeat(12_000) + "LATE CONSTRAINT: retain the original files"),
    ]
    expect(SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "covered" })).toBeUndefined()
    expect(JSON.stringify(messages)).toContain("LATE CONSTRAINT")
  })
})
