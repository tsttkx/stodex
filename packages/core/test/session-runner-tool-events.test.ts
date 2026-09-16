import { expect, test } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import { LLMEvent, Usage } from "@opencode-ai/llm"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionV2 } from "@opencode-ai/core/session"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { createLLMEventPublisher } from "@opencode-ai/core/session/runner/publish-llm-event"

const sessionID = SessionV2.ID.make("ses_tool_event_test")
const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"

const capture = () => {
  const published: Array<{ readonly type: string; readonly data: unknown }> = []
  const events = EventV2.Service.of({
    publishComputed: () => Effect.die("Computed durable events are unavailable in this tool event fixture"),
    publish: (definition, data) =>
      Effect.sync(() => {
        const event = { id: EventV2.ID.create(), type: definition.type, data } as EventV2.Payload<typeof definition>
        published.push({
          type: definition.durable
            ? EventV2.versionedType(definition.type, definition.durable.version)
            : definition.type,
          data,
        })
        return event
      }),
    subscribe: () => Stream.empty,
    all: () => Stream.empty,
    durable: () => Stream.empty,
    listen: () => Effect.succeed(Effect.void),
    project: () => Effect.void,
    replay: () => Effect.void,
    replayAll: () => Effect.succeed(undefined),
    remove: () => Effect.void,
    claim: () => Effect.void,
  })
  return {
    published,
    publisher: createLLMEventPublisher(events, {
      sessionID,
      agent: "build",
      model: {
        id: ModelV2.ID.make("model"),
        providerID: ProviderV2.ID.make("provider"),
      },
    }),
  }
}

const call = LLMEvent.toolCall({ id: "call-image", name: "read", input: { path: "pixel.png" } })
const result = LLMEvent.toolResult({
  id: "call-image",
  name: "read",
  result: {
    type: "content",
    value: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png", name: "pixel.png" },
    ],
  },
  output: {
    structured: { type: "media", mime: "image/png" },
    content: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png", name: "pixel.png" },
    ],
  },
})

test("local tool success serializes media base64 once and reconstructs from structured content", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.publish(result))

  const success = published.find((event) => event.type === "session.next.tool.success.1")
  expect(success).toBeDefined()
  const serialized = JSON.stringify(success)
  expect(serialized.split(base64)).toHaveLength(2)
  expect(success?.data).not.toHaveProperty("result")

  expect(success?.data).toMatchObject({
    content: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" },
    ],
  })
})

test("provider-executed success retains its compatibility result", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.toolCall({ ...call, providerExecuted: true })))
  await Effect.runPromise(publisher.publish(LLMEvent.toolResult({ ...result, providerExecuted: true })))
  const success = published.find((event) => event.type === "session.next.tool.success.1")
  expect(success?.data).toHaveProperty("result")
})

test("binary failure emits no success event", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.toolResult({
        id: call.id,
        name: call.name,
        result: { type: "error", value: "Cannot read binary file" },
      }),
    ),
  )
  expect(published.some((event) => event.type === "session.next.tool.success.1")).toBe(false)
  expect(published.some((event) => event.type === "session.next.tool.failed.1")).toBe(true)
})

test("old success event data containing result still decodes", () => {
  const decoded = Schema.decodeUnknownSync(SessionEvent.Tool.Success.data)({
    sessionID,
    timestamp: Date.now(),
    assistantMessageID: SessionMessage.ID.create(),
    callID: "call-old",
    structured: { type: "media", mime: "image/png" },
    content: [{ type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" }],
    result: { type: "content", value: [{ type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" }] },
    provider: { executed: false },
  })
  expect(decoded.result).toMatchObject({ type: "content" })
})

test("step finish records settlement without publishing step ended", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.stepStart({ index: 0 })))
  await Effect.runPromise(publisher.publish(LLMEvent.stepFinish({ index: 0, reason: "stop" })))

  expect(published.some((event) => event.type === "session.next.step.ended.2")).toBe(false)
  expect(publisher.stepSettlement()).toMatchObject({ finish: "stop" })
})

test("settlement availability is optional for old events and preserves explicit false on the wire", () => {
  const legacy = {
    sessionID,
    timestamp: 200,
    assistantMessageID: "msg_usage_old",
    finish: "stop",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const encode = Schema.encodeSync(SessionEvent.Step.Ended.data)
  const decode = Schema.decodeUnknownSync(SessionEvent.Step.Ended.data)
  expect(encode({ ...decode(legacy), usageKnown: undefined, costKnown: undefined })).toEqual(legacy)
  expect(encode(decode({ ...legacy, usageKnown: true, costKnown: false }))).toMatchObject({
    usageKnown: true,
    costKnown: false,
  })
})

test("provider settlement distinguishes missing, malformed and explicit zero usage", async () => {
  for (const input of [
    { usage: undefined, known: false },
    { usage: new Usage({}), known: false },
    { usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4 }), known: false },
    { usage: new Usage({ inputTokens: 0, nonCachedInputTokens: 0, outputTokens: 0 }), known: true },
    {
      usage: new Usage({
        inputTokens: 10,
        nonCachedInputTokens: 5,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 2,
        outputTokens: 7,
        reasoningTokens: 2,
      }),
      known: true,
    },
    { usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4, outputTokens: -1 }), known: false },
    { usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4, outputTokens: Infinity }), known: false },
    {
      usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4, outputTokens: 2, cacheReadInputTokens: -1 }),
      known: false,
    },
    {
      usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4, outputTokens: 2, reasoningTokens: 3 }),
      known: false,
    },
    {
      usage: new Usage({ inputTokens: 4, nonCachedInputTokens: 4, outputTokens: 2, cacheWriteInputTokens: 1 }),
      known: false,
    },
  ]) {
    const { publisher } = capture()
    await Effect.runPromise(publisher.publish(LLMEvent.stepFinish({ index: 0, reason: "stop", usage: input.usage })))
    expect(publisher.stepSettlement()?.usageKnown).toBe(input.known)
  }
})

test("provider settlement retains cache and reasoning counters without claiming API timing", async () => {
  const { publisher } = capture()
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.stepFinish({
        index: 0,
        reason: "stop",
        usage: new Usage({
          inputTokens: 10,
          nonCachedInputTokens: 5,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          outputTokens: 7,
          reasoningTokens: 2,
        }),
      }),
    ),
  )
  expect(publisher.stepSettlement()).toEqual({
    finish: "stop",
    usageKnown: true,
    tokens: { input: 5, output: 5, reasoning: 2, cache: { read: 3, write: 2 } },
  })
})
