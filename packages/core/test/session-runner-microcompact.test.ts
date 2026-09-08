import { describe, expect, it } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@opencode-ai/llm"
import { Microcompact } from "../src/session/runner/microcompact"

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
