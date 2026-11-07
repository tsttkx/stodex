import { expect, test } from "bun:test"
import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs"
import { presentationTools, presentationToolsFor } from "../src-claude/stodex/presentation-tools"
import { adaptMessageBundles } from "../src-claude/stodex/message-adapter"
import { collapseReadSearchGroups } from "../src-claude/utils/collapseReadSearch"
import { createAssistantMessage, createUserMessage, normalizeMessages } from "../src-claude/utils/messages"

function thinking(text: string, duration = 600) {
  return createAssistantMessage({ content: [{ type: "thinking", thinking: text, thinkingDurationMs: duration } as BetaContentBlock] })
}

test("thinking activity preserves every block and sums milliseconds before rounding", () => {
  const messages = [thinking("FIRST"), thinking("SECOND"), thinking("THIRD")]
  const grouped = collapseReadSearchGroups(messages, presentationTools, true)
  expect(grouped).toHaveLength(1)
  expect(grouped[0]).toMatchObject({ type: "collapsed_read_search", thinkingDurationMs: 1800, searchCount: 0, readCount: 0 })
  if (grouped[0]?.type !== "collapsed_read_search") throw new Error("expected activity group")
  expect(grouped[0].messages).toEqual(messages)
  const extended = collapseReadSearchGroups([...messages, thinking("FOURTH")], presentationTools, true)
  expect(extended[0]?.uuid).toBe(grouped[0].uuid)
  expect(extended[0]).toMatchObject({ thinkingDurationMs: 2400 })
  expect(collapseReadSearchGroups(messages, presentationTools, true)).toEqual(grouped)
})

test("assistant text and user messages retain Claude Code's group boundaries", () => {
  const explanation = createAssistantMessage({ content: "I will inspect the workspace." })
  const user = createUserMessage({ content: [{ type: "text", text: "Continue" }] })
  const grouped = collapseReadSearchGroups([thinking("A"), explanation, thinking("B"), user, thinking("C")], presentationTools, true)
  expect(grouped.map(message => message.type)).toEqual(["collapsed_read_search", "assistant", "collapsed_read_search", "user", "collapsed_read_search"])
  expect(grouped[1]).toBe(explanation)
  expect(grouped[3]).toBe(user)
  expect(grouped.filter(message => message.type === "collapsed_read_search").map(message => message.thinkingDurationMs)).toEqual([600, 600, 600])
})

test("transcript grouping retains the original thinking messages and order", () => {
  const messages = [thinking("FIRST"), thinking("SECOND")]
  expect(collapseReadSearchGroups(messages, presentationTools)).toEqual(messages)
  expect(collapseReadSearchGroups(messages, presentationTools, false)).toEqual(messages)
})

test("restored transcripts suppress both legacy and provider redaction markers", () => {
  const adapted = adaptMessageBundles([{
    info: { id: "redactions", role: "assistant", time: { created: 1, completed: 2 }, finish: "stop" } as never,
    parts: [
      { redacted: true },
      { providerMetadata: { anthropic: { redacted: true } } },
      { providerMetadata: { anthropic: { redacted: false } } },
      { providerMetadata: { anthropic: { redactedData: "opaque" } } },
    ].map((metadata, i) => ({
      type: "reasoning" as const,
      sessionID: "test",
      messageID: "redactions",
      id: `reasoning-${i}`,
      text: i === 2 ? "VISIBLE" : "REDACTED_MARKER",
      time: { start: 1, end: 2 },
      metadata,
    })),
  }])
  const blocks = adapted.messages.flatMap(message => message.type === "assistant" ? message.message.content : [])
  expect(blocks).toMatchObject([
    { type: "redacted_thinking", data: "" },
    { type: "redacted_thinking", data: "" },
    { type: "thinking", thinking: "VISIBLE" },
    { type: "redacted_thinking", data: "" },
  ])
  expect(JSON.stringify(blocks)).not.toContain("REDACTED_MARKER")
})

test("thinking activity preserves tool counts and original transcript data", () => {
  const tool = createAssistantMessage({ content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "src/demo.ts" } }] })
  const result = createUserMessage({ content: [{ type: "tool_result", tool_use_id: "read-1", content: "read output" }] })
  const messages = [thinking("BEFORE"), tool, result, thinking("AFTER")]
  const grouped = collapseReadSearchGroups(messages, presentationTools, true)
  expect(grouped).toHaveLength(1)
  expect(grouped[0]).toMatchObject({ readCount: 1, thinkingDurationMs: 1200 })
  if (grouped[0]?.type !== "collapsed_read_search") throw new Error("expected activity group")
  expect(grouped[0].messages).toEqual(messages)
  const transcript = collapseReadSearchGroups(messages, presentationTools)
  expect(transcript.map(message => message.type)).toEqual(["assistant", "collapsed_read_search", "assistant"])
})

test("durable reasoning adapter and activity grouping retain long thinking without truncation", () => {
  const text = Array.from({ length: 400 }, (_, index) => `REASONING_LINE_${index}`).join("\n")
  const adapted = adaptMessageBundles([{
    info: { id: "long-reasoning", role: "assistant", time: { created: 1, completed: 64001 }, finish: "stop" } as never,
    parts: [
      { id: "reasoning-1", type: "reasoning", text, time: { start: 1, end: 32001 } },
      { id: "reasoning-2", type: "reasoning", text: "LAST_REASONING_BLOCK", time: { start: 32001, end: 64001 } },
    ] as never,
  }])
  const grouped = collapseReadSearchGroups(normalizeMessages(adapted.messages), presentationTools, true)
  expect(grouped).toHaveLength(1)
  expect(grouped[0]).toMatchObject({ thinkingDurationMs: 64000 })
  if (grouped[0]?.type !== "collapsed_read_search") throw new Error("expected activity group")
  expect(grouped[0].messages.flatMap(message => message.type === "assistant"
    ? message.message.content.flatMap(block => block.type === "thinking" ? [block.thinking] : [])
    : [])).toEqual([text, "LAST_REASONING_BLOCK"])
})

test.each(["TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "coordinator_status", "coordinator_graph", "coordinator_control"])("hidden %s bookkeeping keeps one cumulative activity group", (name) => {
  const tool = createAssistantMessage({ content: [{ type: "tool_use", id: "bookkeeping", name, input: { todos: [] } }] })
  const result = createUserMessage({ content: [{ type: "tool_result", tool_use_id: "bookkeeping", content: "updated" }] })
  const messages = [thinking("BEFORE"), tool, result, thinking("AFTER")]
  const grouped = collapseReadSearchGroups(messages, presentationToolsFor([name]), true)
  expect(grouped).toHaveLength(1)
  expect(grouped[0]).toMatchObject({ thinkingDurationMs: 1200, searchCount: 0, readCount: 0, messages })
})

test("hidden assistant placeholders do not split activity or add duration", () => {
  const messages = [thinking("BEFORE"), ...["", "  ", "(no content)", "No response requested."].map(content => createAssistantMessage({ content })), thinking("AFTER")]
  const grouped = collapseReadSearchGroups(messages, presentationTools, true)
  expect(grouped).toHaveLength(1)
  expect(grouped[0]).toMatchObject({ thinkingDurationMs: 1200 })
  expect(collapseReadSearchGroups(messages, presentationTools, false)).toEqual(messages)
})

test("failed tools retain a visible boundary between activity groups", () => {
  const tool = createAssistantMessage({ content: [{ type: "tool_use", id: "failed-read", name: "Read", input: { file_path: "missing.ts" } }] })
  const result = createUserMessage({ content: [{ type: "tool_result", tool_use_id: "failed-read", content: "File not found", is_error: true }] })
  const grouped = collapseReadSearchGroups([thinking("BEFORE"), tool, result, thinking("AFTER")], presentationTools, true)
  expect(grouped.map(message => message.type)).toEqual(["collapsed_read_search", "assistant", "user", "collapsed_read_search"])
  expect(grouped[1]).toBe(tool)
  expect(grouped[2]).toBe(result)
})
