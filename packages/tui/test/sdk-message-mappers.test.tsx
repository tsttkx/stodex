import { expect, test } from "bun:test"
import { Box, renderSync, ThemeProvider } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { Message } from "../src-claude/components/Message"
import {
  fromSDKCompactMetadata,
  localCommandOutputToSDKAssistantMessage,
  toInternalMessages,
  toSDKCompactMetadata,
  toSDKMessages,
  toSDKRateLimitInfo,
} from "../src-claude/utils/messages/mappers"
import { buildMessageLookups, normalizeMessages } from "../src-claude/utils/uiMessages"

const timestamp = "2026-08-12T08:09:10.000Z"

test("complete assistant and user messages retain identifiers, timestamp, metadata, and content order", () => {
  const text = Object.freeze({ type: "text", text: "COMPLETE_REPLY", citations: [] })
  const tool = Object.freeze({ type: "tool_use", id: "read", name: "Read", input: { file_path: "README.md" } })
  const assistant = Object.freeze({
    type: "assistant",
    uuid: randomUUID(),
    timestamp,
    requestId: "request",
    message: Object.freeze({
      id: "provider-message",
      role: "assistant",
      model: "test-model",
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 2 },
      content: Object.freeze([text, tool]),
    }),
  })
  const user = Object.freeze({
    type: "user",
    uuid: randomUUID(),
    timestamp,
    isSynthetic: true,
    message: Object.freeze({
      role: "user",
      content: Object.freeze([{ type: "tool_result", tool_use_id: "read", content: "Read complete" }]),
    }),
    tool_use_result: { files: 1 },
  })
  const result = toInternalMessages([assistant, user])
  expect(result).toMatchObject([
    { type: "assistant", uuid: assistant.uuid, timestamp, requestId: "request", message: assistant.message },
    { type: "user", uuid: user.uuid, timestamp, isMeta: true, message: user.message },
  ])
  if (result[0]?.type !== "assistant") throw new Error("Expected assistant")
  expect(result[0].message.content[0]).toBe(text)
  expect(result[0].message.content[1]).toBe(tool)
  expect(result[1]).not.toHaveProperty("toolUseResult")
  expect(toInternalMessages([assistant, user])).toEqual(result)
})

test("the mapper retains all standard provider content variants", () => {
  const content = [
    { type: "text", text: "Text" },
    { type: "thinking", thinking: "Reasoning", signature: "signed" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "tool_use", id: "tool", name: "Read", input: {} },
    {
      type: "tool_result",
      tool_use_id: "tool",
      content: [
        { type: "text", text: "Result" },
        { type: "tool_reference", tool_name: "Read" },
      ],
    },
    { type: "server_tool_use", id: "search", name: "web_search", input: {} },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
    { type: "document", source: { type: "text", media_type: "text/plain", data: "Document" } },
    {
      type: "search_result",
      source: "https://example.test",
      title: "Evidence",
      content: [{ type: "text", text: "Source text" }],
    },
    { type: "container_upload", file_id: "file" },
    { type: "web_search_tool_result", tool_use_id: "search", content: [] },
    {
      type: "web_fetch_tool_result",
      tool_use_id: "fetch",
      content: { type: "web_fetch_tool_result_error", error_code: "invalid_input" },
    },
    {
      type: "code_execution_tool_result",
      tool_use_id: "code",
      content: { type: "code_execution_tool_result_error", error_code: "unavailable" },
    },
    {
      type: "bash_code_execution_tool_result",
      tool_use_id: "bash",
      content: { type: "bash_code_execution_tool_result_error", error_code: "unavailable" },
    },
    {
      type: "text_editor_code_execution_tool_result",
      tool_use_id: "edit",
      content: { type: "text_editor_code_execution_tool_result_error", error_code: "unavailable" },
    },
    {
      type: "tool_search_tool_result",
      tool_use_id: "tools",
      content: { type: "tool_search_tool_search_result", tool_references: [] },
    },
  ]
  const result = toInternalMessages([{ type: "assistant", uuid: randomUUID(), timestamp, message: { content } }])
  expect(result).toHaveLength(1)
  if (result[0]?.type !== "assistant") throw new Error("Expected assistant")
  expect(result[0].message.content).toEqual(content)
  expect(toSDKMessages(result)[0]).toMatchObject({ message: { content } })
})

test("existing connector and advisor extensions retain their exact content while rejecting malformed fields", () => {
  const content = [
    { type: "connector_text", connector_text: "Connector reply", signature: "signed" },
    { type: "server_tool_use", id: "advisor", name: "advisor", input: { prompt: "Review" } },
    { type: "advisor_tool_result", tool_use_id: "advisor", content: { type: "advisor_result", text: "Reviewed" } },
    {
      type: "advisor_tool_result",
      tool_use_id: "advisor",
      content: { type: "advisor_redacted_result", encrypted_content: "opaque" },
    },
    {
      type: "advisor_tool_result",
      tool_use_id: "advisor",
      content: { type: "advisor_tool_result_error", error_code: "unavailable" },
    },
  ]
  const messages = toInternalMessages([
    {
      type: "assistant",
      uuid: randomUUID(),
      timestamp,
      message: {
        content: [
          ...content,
          { type: "connector_text", connector_text: {}, signature: "signed" },
          { type: "connector_text", connector_text: "Invalid", signature: 1 },
          { type: "server_tool_use", id: "advisor", name: "advisor", input: null },
          { type: "advisor_tool_result", tool_use_id: "advisor", content: null },
          { type: "advisor_tool_result", tool_use_id: "advisor", content: { type: "advisor_result", text: {} } },
          {
            type: "advisor_tool_result",
            tool_use_id: "advisor",
            content: { type: "advisor_redacted_result", encrypted_content: 3 },
          },
          {
            type: "advisor_tool_result",
            tool_use_id: "advisor",
            content: { type: "advisor_tool_result_error", error_code: {} },
          },
        ],
      },
    },
  ])
  expect(messages).toMatchObject([{ type: "assistant", message: { content } }])
  expect(toSDKMessages(messages)).toMatchObject([{ type: "assistant", message: { content } }])
})

test.each(
  [
    null,
    undefined,
    [],
    false,
    3,
    "message",
    {},
    { type: "result", result: "done" },
    { type: "assistant" },
    { type: "user", message: null },
    { type: "assistant", message: "invalid" },
    { type: "assistant", message: { content: {} } },
    { type: "user", message: { content: [null, "text", { type: "text", text: 3 }] } },
  ].map((input) => ({ input })),
)("invalid or unsupported log entries are ignored: %j", (entry) => {
  expect(toInternalMessages([entry.input])).toEqual([])
})

test("bad blocks cannot hide valid neighboring text or reach message normalization", () => {
  const result = toInternalMessages([
    {
      type: "assistant",
      uuid: randomUUID(),
      timestamp,
      message: {
        content: [
          null,
          { type: "text", text: {} },
          { type: "thinking", thinking: {} },
          { type: "tool_use", id: 1, name: {} },
          { type: "text", text: "VISIBLE_TEXT" },
        ],
      },
    },
    {
      type: "user",
      uuid: randomUUID(),
      timestamp,
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tool", content: [{ type: { toString: null } }] },
          { type: "tool_result", tool_use_id: "tool", content: [{ type: "text", text: 5 }] },
          { type: "image", source: null },
          { type: "text", text: "USER_TEXT" },
        ],
      },
    },
  ])
  expect(normalizeMessages(result)).toMatchObject([
    { type: "assistant", message: { content: [{ type: "text", text: "VISIBLE_TEXT" }] } },
    { type: "user", message: { content: [{ type: "text", text: "USER_TEXT" }] } },
  ])
})

test("string content and legacy missing UUID/timestamp produce valid messages", () => {
  const before = Date.now()
  const messages = toInternalMessages([
    { type: "assistant", message: { content: "Assistant text" }, uuid: null, timestamp: "bad-date" },
    { type: "user", message: { content: "User text" } },
  ])
  expect(messages).toMatchObject([
    { type: "assistant", message: { content: [{ type: "text", text: "Assistant text" }] } },
    { type: "user", message: { content: "User text" } },
  ])
  for (const message of messages) {
    expect(message.uuid).toMatch(/^[0-9a-f-]{36}$/)
    if (typeof message.timestamp !== "string") throw new Error("Expected timestamp")
    expect(Date.parse(message.timestamp)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(message.timestamp)).toBeLessThanOrEqual(Date.now())
  }
})

test("compact boundaries preserve their real IDs, timestamp, counts and preserved segment", () => {
  const uuid = randomUUID()
  const compact_metadata = {
    trigger: "manual",
    pre_tokens: 0,
    preserved_segment: {
      head_uuid: randomUUID(),
      anchor_uuid: randomUUID(),
      tail_uuid: randomUUID(),
    },
  }
  const metadata = fromSDKCompactMetadata(compact_metadata)
  expect(toSDKCompactMetadata(metadata)).toEqual(compact_metadata)
  expect(
    toInternalMessages([{ type: "system", subtype: "compact_boundary", uuid, timestamp, compact_metadata }]),
  ).toEqual([
    {
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
      level: "info",
      uuid,
      timestamp,
      compactMetadata: metadata,
    },
  ])
})

test.each(
  [
    null,
    undefined,
    [],
    "invalid",
    { trigger: 1, pre_tokens: "10" },
    { pre_tokens: NaN, preserved_segment: null },
    { pre_tokens: -1, preserved_segment: { head_uuid: 4 } },
  ].map((metadata) => ({ metadata })),
)("malformed compact metadata is safely omitted: %j", (entry) => {
  expect(fromSDKCompactMetadata(entry.metadata)).toEqual({})
  expect(
    toInternalMessages([
      { type: "system", subtype: "compact_boundary", uuid: randomUUID(), timestamp, compact_metadata: entry.metadata },
    ]),
  ).toMatchObject([{ type: "system", subtype: "compact_boundary", compactMetadata: {} }])
})

test("local command and rate limit output retain their real SDK wire shape", () => {
  const uuid = randomUUID()
  const message = localCommandOutputToSDKAssistantMessage(
    "<local-command-stdout>\u001b[31mResult\u001b[0m</local-command-stdout>",
    uuid,
  )
  expect(message).toMatchObject({
    type: "assistant",
    uuid,
    parent_tool_use_id: null,
    message: { content: [{ type: "text", text: "Result" }] },
  })
  expect(message).not.toHaveProperty("content")
  expect(
    toSDKRateLimitInfo({
      status: "allowed_warning",
      utilization: 0.9,
      resetsAt: 10,
      unifiedRateLimitFallbackAvailable: true,
    }),
  ).toEqual({ status: "allowed_warning", utilization: 0.9, resetsAt: 10 })
  expect(toSDKRateLimitInfo(undefined)).toBeUndefined()
})

test("mixed malformed remote logs render valid assistant, user and compact rows without crashing", async () => {
  const messages = normalizeMessages(
    toInternalMessages([
      null,
      { type: "assistant", message: null },
      {
        type: "assistant",
        uuid: randomUUID(),
        timestamp,
        message: { content: [null, { type: "text", text: "VISIBLE_REPLY" }, { type: "text", text: {} }] },
      },
      { type: "user", uuid: randomUUID(), timestamp, message: { content: "VISIBLE_PROMPT" } },
      { type: "system", subtype: "compact_boundary", uuid: randomUUID(), timestamp, compact_metadata: null },
    ]),
  )
  const lookups = buildMessageLookups(messages, messages)
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <Box flexDirection="column">
        {messages.map((message) => (
          <Message
            key={message.uuid}
            message={message}
            lookups={lookups}
            tools={[]}
            commands={[]}
            addMargin={false}
            verbose={false}
            inProgressToolUseIDs={new Set()}
            progressMessagesForMessage={[]}
            shouldAnimate={false}
            shouldShowDot={false}
            isTranscriptMode={false}
            isStatic={false}
          />
        ))}
      </Box>
    </ThemeProvider>,
    { stdout: stdout as NodeJS.WriteStream, stdin: stdin as NodeJS.ReadStream, patchConsole: false },
  )
  try {
    await Bun.sleep(30)
    const output = stripAnsi(chunks.join(""))
    expect(output).toContain("VISIBLE_REPLY")
    expect(output).toContain("VISIBLE_PROMPT")
    expect(output.replace(/\s/g, "")).toContain("Conversationcompacted")
    expect(output).not.toMatch(/TypeError|Error rendering|NaN|undefined/)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
