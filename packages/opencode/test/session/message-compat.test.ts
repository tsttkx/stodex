import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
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
