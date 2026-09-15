import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session-event"
import { SessionMessage } from "../src/session-message"

test("compaction failures preserve historical payloads without a committed field", () => {
  const data = {
    sessionID: Session.ID.create(),
    messageID: SessionMessage.ID.create(),
    timestamp: DateTime.makeUnsafe(0),
    reason: "manual" as const,
    error: "Summary unavailable",
  }
  const encoded = Schema.encodeSync(SessionEvent.Compaction.Failed.data)({
    ...data,
    committed: undefined,
    requestID: undefined,
  })
  expect(encoded).not.toHaveProperty("committed")
  expect(encoded).not.toHaveProperty("requestID")
  expect(Schema.decodeUnknownSync(SessionEvent.Compaction.Failed.data)(encoded)).toEqual(data)
  for (const committed of [true, false]) {
    const encoded = Schema.encodeSync(SessionEvent.Compaction.Failed.data)({
      ...data,
      committed,
      requestID: "compact-request",
    })
    expect(Schema.decodeUnknownSync(SessionEvent.Compaction.Failed.data)(encoded)).toEqual({
      ...data,
      committed,
      requestID: "compact-request",
    })
  }
  expect(() =>
    Schema.decodeUnknownSync(SessionEvent.Compaction.Failed.data)({ ...encoded, committed: "true" }),
  ).toThrow()
})

test("compaction start request IDs are optional correlation fields", () => {
  const data = {
    sessionID: Session.ID.create(),
    messageID: SessionMessage.ID.create(),
    timestamp: DateTime.makeUnsafe(0),
    reason: "manual" as const,
  }
  const encoded = Schema.encodeSync(SessionEvent.Compaction.Started.data)({ ...data, requestID: undefined })
  expect(encoded).not.toHaveProperty("requestID")
  expect(Schema.decodeUnknownSync(SessionEvent.Compaction.Started.data)(encoded)).toEqual(data)
  expect(
    Schema.decodeUnknownSync(SessionEvent.Compaction.Started.data)({ ...encoded, requestID: "compact-request" }),
  ).toEqual({ ...data, requestID: "compact-request" })
  expect(() => Schema.decodeUnknownSync(SessionEvent.Compaction.Started.data)({ ...encoded, requestID: 12 })).toThrow()
})
