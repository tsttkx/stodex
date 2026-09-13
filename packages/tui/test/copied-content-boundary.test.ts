import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  assistantMessageToMessageParam,
  stripExcessMediaItems,
  userMessageToMessageParam,
} from "../src-ccb/services/api/claude"
import {
  roughTokenCountEstimationForMessage,
  roughTokenCountEstimationForMessages,
} from "../src-ccb/services/tokenEstimation"
import { isConnectorTextBlock } from "../src-ccb/types/connectorText"
import type { AssistantMessage, ContentItem, UserMessage } from "../src-ccb/types/message"
import { mergeAssistantMessages } from "../src-ccb/utils/messages"

const extensions: ContentItem[] = [
  { type: "connector_text", connector_text: "historical connector text", signature: "signed" },
  { type: "server_tool_use", id: "advisor-call", name: "advisor", input: { question: "Review this" } },
  {
    type: "advisor_tool_result",
    tool_use_id: "advisor-call",
    content: { type: "advisor_result", text: "Review result" },
  },
  {
    type: "advisor_tool_result",
    tool_use_id: "advisor-call",
    content: { type: "advisor_redacted_result", encrypted_content: "opaque" },
  },
  {
    type: "advisor_tool_result",
    tool_use_id: "advisor-call",
    content: { type: "advisor_tool_result_error", error_code: "unavailable" },
  },
]

test.each(extensions)("legacy SDK conversion rejects unsupported $type without changing history", (block) => {
  const before = structuredClone(block)
  const user: UserMessage = { type: "user", uuid: randomUUID(), message: { content: [block] } }
  const assistant: AssistantMessage = { type: "assistant", uuid: randomUUID(), message: { content: [block] } }
  for (const cache of [false, true]) {
    expect(() => userMessageToMessageParam(user, cache, true)).toThrow("Unsupported content block for this SDK")
    expect(() => assistantMessageToMessageParam(assistant, cache, true)).toThrow(
      "Unsupported content block for this SDK",
    )
    expect(user.message.content).toEqual([before])
    expect(assistant.message.content).toEqual([before])
  }
})

test("standard SDK text, tools and caching retain their fields and isolate request arrays", () => {
  const content: ContentItem[] = [
    { type: "text", text: "question" },
    { type: "tool_result", tool_use_id: "call", content: "result" },
  ]
  const user: UserMessage = { type: "user", uuid: randomUUID(), message: { content } }
  const plain = userMessageToMessageParam(user, false, true)
  expect(plain).toEqual({ role: "user", content })
  expect(plain.content).not.toBe(content)
  const cached = userMessageToMessageParam(user, true, true)
  expect(cached.content).toEqual([content[0], { ...content[1], cache_control: { type: "ephemeral" } }])
  expect(content[1]).not.toHaveProperty("cache_control")
  expect(userMessageToMessageParam(user, true, false)).toEqual(plain)
  expect(userMessageToMessageParam({ ...user, message: { content: "question" } }, false, true)).toEqual({
    role: "user",
    content: "question",
  })
  const tool = {
    type: "tool_use" as const,
    id: "call",
    name: "Read",
    input: { file_path: "AGENTS.md" },
    _geminiThoughtSignature: "provider-private",
  }
  const assistant: AssistantMessage = { type: "assistant", uuid: randomUUID(), message: { content: [tool] } }
  const request = assistantMessageToMessageParam(assistant, true, true)
  expect(request).toEqual({
    role: "assistant",
    content: [{ type: "tool_use", id: "call", name: "Read", input: tool.input, cache_control: { type: "ephemeral" } }],
  })
  expect(tool._geminiThoughtSignature).toBe("provider-private")
  expect(assistantMessageToMessageParam(assistant, false, true).content).toEqual([
    { type: "tool_use", id: "call", name: "Read", input: tool.input },
  ])
  const thinking: ContentItem = { type: "thinking", thinking: "private reasoning", signature: "signed" }
  expect(assistantMessageToMessageParam({ ...assistant, message: { content: [thinking] } }, true, true)).toEqual({
    role: "assistant",
    content: [thinking],
  })
  const server: ContentItem = { type: "server_tool_use", id: "search", name: "web_search", input: { query: "docs" } }
  expect(assistantMessageToMessageParam({ ...assistant, message: { content: [server] } }, false, true)).toEqual({
    role: "assistant",
    content: [server],
  })
  expect(assistantMessageToMessageParam({ ...assistant, message: { content: "answer" } }, false, true)).toEqual({
    role: "assistant",
    content: "answer",
  })
  expect(() => userMessageToMessageParam({ ...user, message: {} }, false, true)).toThrow("without content")
  expect(() => assistantMessageToMessageParam({ ...assistant, message: {} }, false, true)).toThrow("without content")
})

test("media trimming and assistant merging retain every provider extension", () => {
  const image: ContentItem = { type: "image", source: { type: "base64", media_type: "image/png", data: "old" } }
  const result: ContentItem = {
    type: "tool_result",
    tool_use_id: "call",
    content: [
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "old" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "new" } },
    ],
  }
  const first: AssistantMessage = {
    type: "assistant",
    uuid: randomUUID(),
    message: { content: [image, ...extensions] },
  }
  const second: UserMessage = { type: "user", uuid: randomUUID(), message: { content: [result] } }
  const before = structuredClone([first, second])
  const trimmed = stripExcessMediaItems([first, second], 1)
  expect(trimmed[0]?.message.content).toEqual(extensions)
  expect(trimmed[1]?.message.content).toEqual([
    { ...result, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "new" } }] },
  ])
  expect([first, second]).toEqual(before)
  expect(stripExcessMediaItems([first, second], 3)[0]).toBe(first)
  const sibling: AssistantMessage = { type: "assistant", uuid: randomUUID(), message: { content: extensions } }
  expect(mergeAssistantMessages(first, sibling).message.content).toEqual([image, ...extensions, ...extensions])
})

test("copied local estimates accept nested media, extensions and malformed replay values", () => {
  const standard = {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "call",
          content: [
            { type: "text", text: "abcdefgh" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "x".repeat(100_000) } },
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: "x".repeat(100_000) } },
          ],
        },
      ],
    },
  }
  expect(roughTokenCountEstimationForMessage(standard)).toBe(4002)
  for (const block of extensions) {
    const before = structuredClone(block)
    expect(roughTokenCountEstimationForMessage({ type: "assistant", message: { content: [block] } })).toBeGreaterThan(0)
    expect(block).toEqual(before)
  }
  expect(roughTokenCountEstimationForMessages([standard, { type: "user", message: { content: "abcdefgh" } }])).toBe(
    4004,
  )
  expect(roughTokenCountEstimationForMessage({ type: "user", message: { content: {} } })).toBe(0)
  expect(
    roughTokenCountEstimationForMessage({
      type: "user",
      message: {
        content: [
          null,
          false,
          42,
          {},
          { type: "text", text: 42 },
          { type: "thinking" },
          { type: "tool_use", name: null },
          { type: "text", text: "abcdefgh" },
        ],
      },
    }),
  ).toBe(2)
  expect(isConnectorTextBlock(extensions[0])).toBe(true)
  for (const invalid of [
    null,
    {},
    { type: "text", connector_text: "hidden" },
    { type: "connector_text", connector_text: 42 },
  ]) {
    expect(isConnectorTextBlock(invalid)).toBe(false)
  }
})
