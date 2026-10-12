import { describe, expect, test } from "bun:test"
import type { Message, Session, SessionMessage } from "@stodex-ai/sdk/v2/client"
import { createSessionV2Events } from "./session-v2-events"
import { adaptSessionMessages } from "./session-v2-messages"

const session: Session = {
  id: "ses_interruption",
  slug: "interruption",
  title: "Interrupted response",
  projectID: "project",
  directory: "/repo",
  version: "1",
  time: { created: 1, updated: 4 },
}
const assistant: SessionMessage = {
  id: "msg_interruption",
  type: "assistant",
  agent: "general",
  model: { providerID: "provider", id: "model" },
  time: { created: 2 },
  content: [
    { id: "reasoning", type: "reasoning", text: "Partial reasoning" },
    { id: "text", type: "text", text: "Partial answer" },
  ],
}

describe("V2 interruption classification", () => {
  for (const input of [
    { message: "Provider turn interrupted", name: "MessageAbortedError" },
    { message: "Tool execution interrupted", name: "MessageAbortedError" },
    { message: "[Tool use interrupted]", name: "MessageAbortedError" },
    { message: "[Request interrupted by user]", name: "MessageAbortedError" },
    { message: "[Request interrupted by user for tool use]", name: "MessageAbortedError" },
    { message: "Provider unavailable", name: "APIError" },
    { message: "Provider connection interrupted by timeout", name: "APIError" },
    { message: "Provider turn interrupted: upstream socket failed", name: "APIError" },
    { message: "Service returned: [Request interrupted by user]", name: "APIError" },
  ] as const) {
    test(`live and reloaded ${input.message} preserve the same error classification and partial content`, () => {
      const bundle = adaptSessionMessages([assistant], session)[0]
      const state = { info: bundle.info, refreshes: [] as string[] }
      const apply = createSessionV2Events({
        session: () => session,
        messages: () => [state.info],
        parts: () => bundle.parts,
        apply: (event) => {
          expect(event.type).toBe("message.updated")
          state.info = (event.properties as { info: Message }).info
        },
        refresh: (id) => state.refreshes.push(id),
      })
      const error = { type: "unknown" as const, message: input.message }
      expect(
        apply({
          type: "session.next.step.failed",
          properties: { sessionID: session.id, assistantMessageID: assistant.id, timestamp: 4, error },
        }),
      ).toBe(true)
      const restored = adaptSessionMessages(
        [{ ...assistant, time: { created: 2, completed: 4 }, finish: "error", error }],
        session,
      )[0]
      if (state.info.role !== "assistant" || restored.info.role !== "assistant")
        throw new Error("Expected assistant messages")
      expect(state.info.error).toEqual(restored.info.error)
      expect(state.info.error).toMatchObject({ name: input.name, data: { message: input.message } })
      expect(state.info.time).toEqual({ created: 2, completed: 4 })
      expect(restored.parts.map((part) => "text" in part && part.text)).toEqual([
        "Partial reasoning",
        "Partial answer",
      ])
      expect(bundle.parts.map((part) => "text" in part && part.text)).toEqual([
        "Partial reasoning",
        "Partial answer",
      ])
      expect(state.refreshes).toEqual([session.id])
    })
  }

  test("reloaded structured-output failure retains its existing non-abort classification", () => {
    const restored = adaptSessionMessages(
      [{ ...assistant, error: { type: "structured_output", message: "Invalid output", retries: 2 } }],
      session,
    )[0]
    expect(restored.info).toMatchObject({
      error: { name: "UnknownError", data: { message: "Invalid output" } },
    })
  })
})
