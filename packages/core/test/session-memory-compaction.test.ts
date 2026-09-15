import { describe, expect, test } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@opencode-ai/llm"
import { SessionMemoryCompaction } from "@opencode-ai/core/session/runner/session-memory-compaction"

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
      SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "message-4" })?.map(
        (message) => message.id,
      ),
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
      Message.tool(
        ToolResultPart.make({ id: "tool-1", name: "read", result: { type: "text", value: "content" } }),
      ),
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
})
