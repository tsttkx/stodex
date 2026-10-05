import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeParser, type Event, type Retry } from "effect/unstable/encoding/Sse"
import { Framing } from "../src/route/framing"

test("SSE batches retain event identity, multiline data, colons, and a partial final event", () => {
  const received: Array<Event | Retry> = []
  const parser = makeParser((event) => received.push(event))
  parser.feed(
    ': keepalive\nevent: tool\nid: first\ndata: {\ndata: "url":"https://local.test:8080"}\n\n' +
      "event: text\nid: second\ndata: complete\n\n" +
      "event: text\nid: third\ndata: par",
  )
  expect(received).toEqual([
    { _tag: "Event", event: "tool", id: "first", data: '{\n"url":"https://local.test:8080"}' },
    { _tag: "Event", event: "text", id: "second", data: "complete" },
  ])
  parser.feed("tial\n\n")
  expect(received.at(-1)).toEqual({ _tag: "Event", event: "text", id: "third", data: "partial" })
})

test.each(["\n", "\r", "\r\n"])("SSE accepts every chunk boundary with %j line endings", (newline) => {
  const source = [
    "event: tool",
    "id: one",
    "data: first:line",
    "data: second",
    "",
    "event: text",
    "data: next",
    "",
    "",
  ].join(newline)
  const expected = [
    { _tag: "Event", event: "tool", id: "one", data: "first:line\nsecond" },
    { _tag: "Event", event: "text", id: undefined, data: "next" },
  ] satisfies Event[]
  for (let index = 0; index <= source.length; index++) {
    const received: Array<Event | Retry> = []
    const parser = makeParser((event) => received.push(event))
    parser.feed(source.slice(0, index))
    parser.feed(source.slice(index))
    expect({ index, received }).toEqual({ index, received: expected })
  }
})

test("provider SSE framing preserves UTF-8 split into single bytes and filters keepalives", async () => {
  const data = '{"delta":"中文🙂:value"}'
  const bytes = new TextEncoder().encode(`: keepalive\r\ndata: ${data}\r\n\r\ndata:\r\n\r\ndata: [DONE]\r\n\r\n`)
  const result = await Effect.runPromise(
    Framing.sse.frame(Stream.fromIterable(Array.from(bytes, (byte) => new Uint8Array([byte])))).pipe(Stream.runCollect),
  )
  expect(Array.from(result)).toEqual([data])
})

test.each(["\n", "\r", "\r\n"])("provider SSE retry directives preserve later frames with %j endings", async (newline) => {
  const source = [
    "retry: 1000", "", "data: first", "", "retry: 2000", "data: second", "", "data: third", "", "",
  ].join(newline)
  for (let index = 0; index <= source.length; index++) {
    const result = await Effect.runPromise(Framing.sse.frame(Stream.fromIterable([
      new TextEncoder().encode(source.slice(0, index)),
      new TextEncoder().encode(source.slice(index)),
    ], { chunkSize: 1 })).pipe(Stream.runCollect))
    expect({ index, result }).toEqual({ index, result: ["first", "second", "third"] })
  }
})

test("large SSE batches avoid repeated scanning of preceding events", () => {
  const frame = 'data: {"type":"response.function_call_arguments.delta","item_id":"item_1","delta":"abc"}\n\n'
  const total = 4_000
  const individual = makeParser(() => {})
  for (let index = 0; index < 100; index++) individual.feed(frame)
  const individualStarted = performance.now()
  for (let index = 0; index < total; index++) individual.feed(frame)
  const individualMs = performance.now() - individualStarted
  let count = 0
  const batched = makeParser(() => count++)
  const source = frame.repeat(total)
  const batchedStarted = performance.now()
  batched.feed(source)
  const batchedMs = performance.now() - batchedStarted
  expect(count).toBe(total)
  // Allow substantial scheduling noise while rejecting the quadratic parser's
  // multi-second stall on the same event count supplied in one network chunk.
  expect(batchedMs).toBeLessThan(Math.max(500, individualMs * 30))
})
