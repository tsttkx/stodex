import { describe, expect, it } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@opencode-ai/llm"
import { PairToolResults } from "../src/session/runner/pair-tool-results"

describe("SessionRunner tool-result pairing", () => {
  it("inserts the Claude synthetic error for an interrupted tool call", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant(ToolCallPart.make({ id: "call", name: "read", input: {} })),
    ])

    expect(result.at(-1)).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "call",
          result: { type: "error", value: PairToolResults.SYNTHETIC_TOOL_RESULT_PLACEHOLDER },
        },
      ],
    })
  })

  it("removes orphan results and duplicate tool calls", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant([
        ToolCallPart.make({ id: "call", name: "read", input: {} }),
        ToolCallPart.make({ id: "call", name: "read", input: {} }),
      ]),
      Message.tool(ToolResultPart.make({ id: "orphan", name: "read", result: "orphan" })),
    ])

    expect(result.filter((message) => message.role === "assistant")[0]?.content).toHaveLength(1)
    expect(
      result.some(
        (message) =>
          message.role === "tool" &&
          message.content.some((part) => part.type === "tool-result" && part.id === "orphan"),
      ),
    ).toBe(false)
  })

  it("keeps the payload user-first when resume starts with an orphan result", () => {
    const result = PairToolResults.repair([
      Message.tool(ToolResultPart.make({ id: "orphan", name: "read", result: "orphan" })),
      Message.assistant("continued"),
    ])

    expect(result[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: PairToolResults.ORPHANED_TOOL_RESULT_PLACEHOLDER }],
    })
    expect(result[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "continued" }] })
  })

  it("deduplicates tool calls across assistant messages and preserves role alternation", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant(ToolCallPart.make({ id: "call", name: "read", input: {} })),
      Message.tool(ToolResultPart.make({ id: "call", name: "read", result: "first" })),
      Message.assistant(ToolCallPart.make({ id: "call", name: "read", input: {} })),
      Message.tool(ToolResultPart.make({ id: "call", name: "read", result: "duplicate" })),
    ])

    expect(
      result.flatMap((message) => message.content).filter((part) => part.type === "tool-call" && part.id === "call"),
    ).toHaveLength(1)
    expect(result.at(-2)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: PairToolResults.TOOL_USE_INTERRUPTED_PLACEHOLDER }],
    })
    expect(result.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: PairToolResults.NO_CONTENT_PLACEHOLDER }],
    })
  })

  it("deduplicates tool results while preserving the first result and original result order", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant([
        ToolCallPart.make({ id: "missing", name: "read", input: {} }),
        ToolCallPart.make({ id: "second", name: "write", input: {} }),
        ToolCallPart.make({ id: "first", name: "read", input: {} }),
      ]),
      Message.tool(ToolResultPart.make({ id: "first", name: "read", result: "first result" })),
      Message.tool(ToolResultPart.make({ id: "second", name: "write", result: "second result" })),
      Message.tool(ToolResultPart.make({ id: "first", name: "read", result: "duplicate result" })),
    ])

    expect(
      result
        .filter((message) => message.role === "tool")
        .flatMap((message) => message.content)
        .map((part) => (part.type === "tool-result" ? [part.id, part.result] : [])),
    ).toEqual([
      ["missing", { type: "error", value: PairToolResults.SYNTHETIC_TOOL_RESULT_PLACEHOLDER }],
      ["first", { type: "json", value: "first result" }],
      ["second", { type: "json", value: "second result" }],
    ])
  })

  it("strips interrupted provider-executed calls but keeps paired server calls", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant([
        ToolCallPart.make({ id: "orphan", name: "web_search", input: {}, providerExecuted: true }),
        ToolCallPart.make({ id: "paired", name: "web_search", input: {}, providerExecuted: true }),
        ToolResultPart.make({ id: "paired", name: "web_search", result: { hits: 1 }, providerExecuted: true }),
      ]),
    ])

    expect(result.at(-1)?.content).toEqual([
      ToolCallPart.make({ id: "paired", name: "web_search", input: {}, providerExecuted: true }),
      ToolResultPart.make({ id: "paired", name: "web_search", result: { hits: 1 }, providerExecuted: true }),
    ])
  })

  it("preserves non-result content after repaired tool results", () => {
    const result = PairToolResults.repair([
      Message.user("prompt"),
      Message.assistant(ToolCallPart.make({ id: "call", name: "read", input: {} })),
      Message.make({
        role: "tool",
        content: [
          ToolResultPart.make({ id: "call", name: "read", result: "result" }),
          Message.text("follow-up"),
        ],
      }),
    ])

    expect(result.at(-2)).toMatchObject({ role: "tool", content: [{ type: "tool-result", id: "call" }] })
    expect(result.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "follow-up" }] })
  })
})
