import { EventStreamCodec } from "@smithy/eventstream-codec"
import { fromUtf8, toUtf8 } from "@smithy/util-utf8"
import { describe, expect } from "bun:test"
import { Effect, Stream } from "effect"
import { BedrockEventStream } from "../src/protocols/bedrock-event-stream"
import { it } from "./lib/effect"

const codec = new EventStreamCodec(toUtf8, fromUtf8)
const frame = codec.encode({
  headers: {
    ":message-type": { type: "string", value: "event" },
    ":event-type": { type: "string", value: "contentBlockDelta" },
  },
  body: new TextEncoder().encode(JSON.stringify({ contentBlockIndex: 0, delta: { text: "你好" }, p: "padding" })),
})

describe("Bedrock event-stream framing", () => {
  it.effect("decodes UTF-8 payloads at every byte split and resets state on replay", () =>
    Effect.gen(function* () {
      for (let split = 0; split <= frame.length; split++) {
        const stream = BedrockEventStream.framing("test").frame(
          Stream.fromIterable([frame.slice(0, split), frame.slice(split)], { chunkSize: 1 }),
        )
        const expected = [{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "你好" } } }]
        expect(yield* Stream.runCollect(stream)).toEqual(expected)
        expect(yield* Stream.runCollect(stream)).toEqual(expected)
      }
    }),
  )

  for (const offset of [8, frame.length - 1]) {
    it.effect(`rejects corrupted CRC at offset ${offset}`, () =>
      Effect.gen(function* () {
        const bytes = frame.slice()
        bytes[offset] ^= 1
        const result = yield* BedrockEventStream.framing("test")
          .frame(Stream.make(bytes))
          .pipe(Stream.runCollect, Effect.result)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") expect(result.failure.reason._tag).toBe("InvalidProviderOutput")
      }),
    )
  }
})
