import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionMessageCompat } from "../../src/session/message-compat"

const session = Schema.decodeUnknownSync(SessionV2.Info)({
  id: "ses_compat",
  projectID: "global",
  title: "Compatibility",
  agent: "general",
  model: { providerID: "test", id: "model", variant: "default" },
  location: { directory: process.cwd() },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})

test("compacted context slices have a valid boundary anchor before the next user message", () => {
  const input = [
    { id: "msg_boundary", type: "compaction", reason: "auto", summary: "Keep auditing", recent: "Read PDF pages", time: { created: 1 } },
    { id: "msg_restored", sessionID: session.id, type: "synthetic", text: "Restored PDF tools", metadata: { modelVisible: true }, time: { created: 2 } },
    { id: "msg_next", type: "user", text: "Continue", time: { created: 3 } },
    { id: "msg_result", sessionID: session.id, type: "synthetic", text: "Continuing", time: { created: 4 } },
  ].map((message) => Schema.decodeUnknownSync(SessionMessage.Message)(message))
  const result = SessionMessageCompat.messages(input, session, { display: true })
  expect(result.map((message) => String(message.info.id))).toEqual(input.map((message) => String(message.id)))
  expect(result[0]?.info).toMatchObject({ parentID: "msg_boundary" })
  expect(result[1]?.info).toMatchObject({ parentID: "msg_boundary" })
  expect(result[3]?.info).toMatchObject({ parentID: "msg_next" })
  expect(SessionMessageCompat.messages([], session, { display: true })).toEqual([])
})

test("command envelopes preserve parent IDs, tool results, usage and attachments", () => {
  const input = [
    { id: "msg_user", type: "user", text: "audit", time: { created: 1 } },
    {
      id: "msg_answer",
      type: "assistant",
      agent: "general",
      model: session.model,
      time: { created: 2, completed: 3 },
      finish: "stop",
      cost: 0.1,
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 0 } },
      content: [
        {
          id: "call_1",
          type: "tool",
          name: "read",
          time: { created: 2, completed: 3 },
          state: {
            status: "completed",
            structured: {},
            input: { path: "a.txt" },
            content: [{ type: "text", text: "file content" }],
            attachments: [{ uri: "data:text/plain;base64,YQ==", name: "a.txt", mime: "text/plain" }],
          },
        },
        { id: "text_1", type: "text", text: "done" },
      ],
    },
  ].map((message) => Schema.decodeUnknownSync(SessionMessage.Message)(message))
  const result = SessionMessageCompat.messages(input, session)
  expect(result[1]?.info).toMatchObject({
    role: "assistant",
    parentID: "msg_user",
    tokens: { output: 5 },
    time: { completed: 3 },
  })
  expect(result[1]?.parts[0]).toMatchObject({
    id: "prt_call_1",
    callID: "call_1",
    state: { status: "completed", output: "file content", attachments: [{ filename: "a.txt" }] },
  })
  expect(result[1]?.parts[1]).toMatchObject({ text: "done" })
  expect(DateTime.toEpochMillis(input[0]!.time.created)).toBe(1)
})

test("display projection includes local output, shell results and compaction without changing command history", () => {
  const input = [
    {
      id: "msg_command",
      sessionID: session.id,
      type: "synthetic",
      text: "/skills",
      time: { created: 1 },
      metadata: { displayRole: "user", memoryCommandOutput: true, modelVisible: false },
    },
    {
      id: "msg_result",
      sessionID: session.id,
      type: "synthetic",
      text: "Skills list",
      time: { created: 1 },
      metadata: { displayRole: "assistant", memoryCommandOutput: true, modelVisible: false, parentID: "msg_command" },
    },
    {
      id: "msg_shell",
      type: "shell",
      callID: "call_shell",
      command: "echo value",
      output: "value",
      time: { created: 2, completed: 3 },
    },
    {
      id: "msg_compaction",
      type: "compaction",
      reason: "manual",
      summary: "Saved summary",
      recent: "Recent context",
      time: { created: 4 },
    },
    { id: "msg_system", type: "system", text: "Hidden model instructions", time: { created: 5 } },
  ].map((message) => Schema.decodeUnknownSync(SessionMessage.Message)(message))
  expect(SessionMessageCompat.messages(input, session)).toEqual([])
  const result = SessionMessageCompat.messages(input, session, { display: true })
  expect(result.map((message) => String(message.info.id))).toEqual([
    "msg_command",
    "msg_result",
    "msg_shell",
    "msg_compaction",
  ])
  expect(result[0]?.parts[0]).toMatchObject({ text: "/skills", synthetic: false })
  expect(result[1]?.info).toMatchObject({ role: "assistant", parentID: "msg_command", time: { completed: 1 } })
  expect(result[2]?.parts).toMatchObject([
    { text: "echo value", metadata: { claudeType: "bash-input" } },
    { text: "value", metadata: { claudeType: "bash-output" } },
  ])
  expect(result[3]).toMatchObject({
    contextSummary: "Saved summary",
    contextRecent: "Recent context",
    parts: [{ type: "compaction", auto: false }],
  })
})
