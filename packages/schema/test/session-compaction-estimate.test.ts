import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session-event"
import { SessionMessage } from "../src/session-message"

test("compaction estimates remain optional in historical messages and events", () => {
  const message = {
    id: SessionMessage.ID.create(),
    type: "compaction" as const,
    reason: "manual" as const,
    summary: "Preserved work",
    recent: "",
    time: { created: DateTime.makeUnsafe(0) },
  }
  const event = {
    sessionID: Session.ID.create(),
    messageID: message.id,
    timestamp: message.time.created,
    reason: message.reason,
    text: message.summary,
    recent: message.recent,
  }
  const encodedMessage = Schema.encodeSync(SessionMessage.Compaction)({ ...message, tokenEstimate: undefined })
  const encodedEvent = Schema.encodeSync(SessionEvent.Compaction.Ended.data)({ ...event, tokenEstimate: undefined })
  expect(encodedMessage).not.toHaveProperty("tokenEstimate")
  expect(encodedEvent).not.toHaveProperty("tokenEstimate")
  expect(Schema.decodeUnknownSync(SessionMessage.Compaction)(encodedMessage)).toEqual(message)
  expect(Schema.decodeUnknownSync(SessionEvent.Compaction.Ended.data)(encodedEvent)).toMatchObject(event)
})

test("compaction estimates round-trip and reject invalid token counts", () => {
  const message = {
    id: SessionMessage.ID.create(),
    type: "compaction" as const,
    reason: "auto" as const,
    summary: "Preserved work",
    recent: "",
    time: { created: DateTime.makeUnsafe(0) },
    tokenEstimate: { before: 100_000, after: 20_000 },
  }
  const encoded = Schema.encodeSync(SessionMessage.Compaction)(message)
  expect(Schema.decodeUnknownSync(SessionMessage.Compaction)(encoded)).toEqual(message)
  for (const tokenEstimate of [
    { before: -1, after: 0 },
    { before: 1, after: 0.5 },
  ])
    expect(() => Schema.decodeUnknownSync(SessionMessage.Compaction)({ ...encoded, tokenEstimate })).toThrow()
  expect(SessionEvent.Compaction.Ended.data.fields.tokenEstimate).toBe(SessionMessage.Compaction.fields.tokenEstimate)
})
