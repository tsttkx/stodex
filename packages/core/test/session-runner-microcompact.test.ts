import { describe, expect, it } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@stodex-ai/llm"
import { Microcompact } from "../src/session/runner/microcompact"
import { ToolOutputStore } from "../src/tool-output-store"
import { CompactionToolOutput } from "../src/session/compaction-tool-output"
import { SessionMemoryCompaction } from "../src/session/runner/session-memory-compaction"

const settings = { enabled: true, gapThresholdMinutes: 60, keepRecent: 1 }

const messages = [
  Message.assistant([
    ToolCallPart.make({ id: "old", name: "read", input: {} }),
  ]),
  Message.tool(ToolResultPart.make({ id: "old", name: "read", result: "old output" })),
  Message.assistant([
    ToolCallPart.make({ id: "new", name: "read", input: {} }),
  ]),
  Message.tool(ToolResultPart.make({ id: "new", name: "read", result: "new output" })),
]

describe("SessionRunner microcompact", () => {
  it.each(["text", "content", "error", "json"] as const)("preserves an old %s preview and refuses incomplete cached summaries", (type) => {
    const preview = ToolOutputStore.buildPersistedOutput({
      filepath: "D:/managed/unseen-result.txt", originalSize: 50_000, preview: "navigation only", hasMore: true,
    })
    const input = [
      Message.user("Preserve all source findings"),
      messages[0]!,
      Message.tool(ToolResultPart.make({ id: "old", name: "read", result: type === "content"
        ? { type, value: [{ type: "text", text: preview }] }
        : { type, value: preview } })),
      ...messages.slice(2),
      Message.make({ id: "covered", role: "assistant", content: "Waiting for the next instruction" }),
    ]
    const result = Microcompact.apply({ messages: input, querySource: "repl_main_thread", lastAssistantTime: 0, now: 61 * 60_000, settings })
    expect(result.replacements).toEqual([])
    expect(JSON.stringify(result.messages)).toContain("D:/managed/unseen-result.txt")
    expect(CompactionToolOutput.references(result.messages)).toHaveLength(1)
    expect(SessionMemoryCompaction.prepare({ messages: result.messages, lastSummarizedMessageID: "covered" })).toBeUndefined()
    expect(Microcompact.apply({ messages: result.messages, querySource: "repl_main_thread", lastAssistantTime: 0, now: 120 * 60_000, settings }).replacements).toEqual([])
  })

  it("keeps recent tool output and clears older output after the cache gap", () => {
    const result = Microcompact.apply({
      messages,
      querySource: "repl_main_thread",
      lastAssistantTime: 0,
      now: 61 * 60_000,
      settings,
    })

    expect(result.replacements).toEqual([
      { toolUseID: "old", replacement: "[Old tool result content cleared]" },
    ])
    expect(result.messages[1]?.content[0]).toMatchObject({
      type: "tool-result",
      result: { type: "text", value: "[Old tool result content cleared]" },
    })
    expect(result.messages[3]?.content[0]).toMatchObject({
      type: "tool-result",
      result: { type: "json", value: "new output" },
    })
  })

  it("does not compact forks or disabled configurations", () => {
    expect(
      Microcompact.apply({
        messages,
        querySource: "agent_summary",
        lastAssistantTime: 0,
        now: 61 * 60_000,
        settings,
      }).replacements,
    ).toEqual([])
    expect(
      Microcompact.apply({
        messages,
        querySource: "repl_main_thread",
        lastAssistantTime: 0,
        now: 61 * 60_000,
        settings: { ...settings, enabled: false },
      }).replacements,
    ).toEqual([])
  })
})
