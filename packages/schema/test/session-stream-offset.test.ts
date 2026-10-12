import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session-event"
import { SessionMessage } from "../src/session-message"

for (const kind of ["text", "reasoning"] as const) {
  test(`${kind} stream offsets are optional for old clients and validate UTF-16 positions`, () => {
    const schema = kind === "text" ? SessionEvent.Text.Delta.data : SessionEvent.Reasoning.Delta.data
    const input = {
      sessionID: Session.ID.create(),
      assistantMessageID: SessionMessage.ID.create(),
      timestamp: 0,
      delta: "中😀",
      textID: "text",
      reasoningID: "reasoning",
    }
    const decoded = Schema.decodeUnknownSync(schema)(input)
    expect(Schema.encodeSync(schema)({ ...decoded, offset: undefined })).not.toHaveProperty("offset")
    for (const offset of [0, "中😀".length]) {
      const encoded = Schema.encodeSync(schema)({ ...decoded, offset })
      expect(Schema.decodeUnknownSync(schema)(encoded).offset).toBe(offset)
    }
    for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => Schema.decodeUnknownSync(schema)({ ...input, offset })).toThrow()
    }
    expect((kind === "text" ? SessionEvent.Text.Delta : SessionEvent.Reasoning.Delta).durable).toBeUndefined()
  })
}
