import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { Prompt } from "../src/prompt"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session-event"
import { SessionMessage } from "../src/session-message"

test("prompt event metadata remains optional for historical admissions and messages", () => {
  const data = {
    sessionID: Session.ID.create(),
    messageID: SessionMessage.ID.create(),
    timestamp: DateTime.makeUnsafe(0),
    prompt: Prompt.make({ text: "Existing prompt" }),
    delivery: "steer" as const,
  }
  for (const event of [SessionEvent.PromptAdmitted, SessionEvent.Prompted]) {
    const historical = Schema.encodeSync(event.data)({ ...data, metadata: undefined })
    expect(historical).not.toHaveProperty("metadata")
    expect(Schema.decodeUnknownSync(event.data)(historical)).toEqual(data)
    const metadata = { ordinaryTaskProgress: true, origin: { kind: "agent-message", sessionID: data.sessionID } }
    const encoded = Schema.encodeSync(event.data)({ ...data, metadata })
    expect(Schema.decodeUnknownSync(event.data)(encoded).metadata).toEqual(metadata)
  }
  expect(Prompt.fields).not.toHaveProperty("metadata")
})
