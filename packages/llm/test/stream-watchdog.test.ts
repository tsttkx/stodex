import { Cause, Effect, Exit, Fiber, Latch, Random, Ref, Stream } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect } from "bun:test"
import { LLM, LLMError } from "../src"
import { LLMClient } from "../src/route"
import {
  StreamIdleWatchdog,
  withStreamIdleWatchdog,
  type StreamIdleWatchdogOptions,
} from "../src/route/transport/http"
import * as OpenAIChat from "../src/protocols/openai-chat"
import { dynamicResponse } from "./lib/http"
import { deltaChunk, finishChunk } from "./lib/openai-chunks"
import { sseEvents } from "./lib/sse"
import { it } from "./lib/effect"

const enabled = { enabled: true, timeoutMs: 100 } satisfies StreamIdleWatchdogOptions

const randomMidpoint = {
  nextDoubleUnsafe: () => 0.5,
  nextIntUnsafe: () => 0,
}

describe("stream idle watchdog", () => {
  it.effect("leaves idle streams running when disabled", () =>
    Effect.gen(function* () {
      const canceled = yield* Ref.make(false)
      const fiber = yield* withStreamIdleWatchdog(
        Stream.never.pipe(Stream.ensuring(Ref.set(canceled, true))),
        "test/route",
        { enabled: false, timeoutMs: 100 },
      ).pipe(Stream.runDrain, Effect.forkChild)

      yield* TestClock.adjust(1_000)
      expect(fiber.pollUnsafe()).toBeUndefined()

      yield* Fiber.interrupt(fiber)
      expect(yield* Ref.get(canceled)).toBe(true)
    }),
  )

  it.effect("warns halfway without ending the stream and clears the timer on interrupt", () =>
    Effect.gen(function* () {
      const warnings = yield* Ref.make(0)
      const canceled = yield* Ref.make(false)
      const fiber = yield* withStreamIdleWatchdog(
        Stream.never.pipe(Stream.ensuring(Ref.set(canceled, true))),
        "test/route",
        enabled,
        Ref.update(warnings, (value) => value + 1),
      ).pipe(Stream.runDrain, Effect.forkChild)

      yield* TestClock.adjust(49)
      expect(yield* Ref.get(warnings)).toBe(0)

      yield* TestClock.adjust(1)
      expect(yield* Ref.get(warnings)).toBe(1)
      expect(fiber.pollUnsafe()).toBeUndefined()

      yield* Fiber.interrupt(fiber)
      const exit = fiber.pollUnsafe()
      expect(exit !== undefined && Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
      expect(yield* Ref.get(canceled)).toBe(true)

      yield* TestClock.adjust(1_000)
      expect(yield* Ref.get(warnings)).toBe(1)
    }),
  )

  it.effect("fails with a retryable transport error at the idle timeout", () =>
    Effect.gen(function* () {
      const fiber = yield* withStreamIdleWatchdog(Stream.never, "test/route", enabled, Effect.void).pipe(
        Stream.runDrain,
        Effect.forkChild,
      )

      yield* TestClock.adjust(99)
      expect(fiber.pollUnsafe()).toBeUndefined()

      yield* TestClock.adjust(1)
      const error = yield* Fiber.join(fiber).pipe(Effect.flip)
      expect(error).toBeInstanceOf(LLMError)
      expect(error).toMatchObject({
        retryable: true,
        reason: { _tag: "Transport", kind: "StreamIdleTimeout" },
      })
    }),
  )

  it.effect("resets warning and timeout timing after every chunk", () =>
    Effect.gen(function* () {
      const warnings = yield* Ref.make(0)
      const stream = Stream.fromEffect(Effect.sleep(75).pipe(Effect.as("first"))).pipe(
        Stream.concat(Stream.fromEffect(Effect.sleep(75).pipe(Effect.as("second")))),
      )
      const fiber = yield* withStreamIdleWatchdog(
        stream,
        "test/route",
        enabled,
        Ref.update(warnings, (value) => value + 1),
      ).pipe(Stream.runCollect, Effect.forkChild)

      yield* TestClock.adjust(50)
      expect(yield* Ref.get(warnings)).toBe(1)
      yield* TestClock.adjust(25)
      yield* TestClock.adjust(50)
      expect(yield* Ref.get(warnings)).toBe(2)
      yield* TestClock.adjust(25)

      expect(Array.from(yield* Fiber.join(fiber))).toEqual(["first", "second"])
    }),
  )

  it.effect("clears warning timers after clean and error exits", () =>
    Effect.gen(function* () {
      const warnings = yield* Ref.make(0)
      const warning = Ref.update(warnings, (value) => value + 1)

      yield* withStreamIdleWatchdog(Stream.make("done"), "test/route", enabled, warning).pipe(Stream.runDrain)
      const failure = yield* withStreamIdleWatchdog(
        Stream.fail("expected failure"),
        "test/route",
        enabled,
        warning,
      ).pipe(Stream.runDrain, Effect.flip)
      expect(failure).toBe("expected failure")

      yield* TestClock.adjust(1_000)
      expect(yield* Ref.get(warnings)).toBe(0)
    }),
  )

  it.effect("aborts an idle response body and retries the same provider request", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const notices = yield* Ref.make<ReadonlyArray<number>>([])
      const started = yield* Latch.make()
      const retried = yield* Latch.make()
      const canceled = { value: false }
      const idleBody = new ReadableStream<Uint8Array>({
        cancel() {
          canceled.value = true
        },
      })
      const model = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1" } })
        .model({ id: "gpt-4o-mini" })
      const fiber = yield* LLMClient.stream(LLM.request({ model, prompt: "Say hello." }), {
        onRetry: (notice) => Ref.update(notices, (current) => [...current, notice.attempt]),
      }).pipe(
        Stream.runCollect,
        Effect.provide(
          dynamicResponse((input) =>
            Effect.gen(function* () {
              const attempt = yield* Ref.getAndUpdate(attempts, (value) => value + 1)
              if (attempt === 0) {
                yield* started.open
                return input.respond(idleBody, { headers: { "content-type": "text/event-stream" } })
              }
              yield* retried.open
              return input.respond(
                sseEvents(deltaChunk({ role: "assistant", content: "Hello" }), finishChunk("stop")),
                { headers: { "content-type": "text/event-stream" } },
              )
            }),
          ),
        ),
        Effect.provideService(StreamIdleWatchdog, enabled),
        Effect.provideService(Random.Random, randomMidpoint),
        Effect.forkChild,
      )

      yield* started.await
      expect(yield* Ref.get(attempts)).toBe(1)

      yield* TestClock.adjust(100)
      expect(canceled.value).toBe(true)
      expect(yield* Ref.get(notices)).toEqual([1])

      yield* TestClock.adjust(562)
      expect(yield* Ref.get(attempts)).toBe(1)
      yield* TestClock.adjust(1)
      yield* retried.await

      const events = yield* Fiber.join(fiber)
      expect(yield* Ref.get(attempts)).toBe(2)
      expect(Array.from(events).some((event) => event.type === "finish")).toBe(true)
    }),
  )

  it.effect("shares one retry budget across status failures and an idle stream", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const notices = yield* Ref.make<ReadonlyArray<number>>([])
      const idleStarted = yield* Latch.make()
      const idleBody = new ReadableStream<Uint8Array>()
      const model = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1" } })
        .model({ id: "gpt-4o-mini" })
      const fiber = yield* LLMClient.stream(LLM.request({ model, prompt: "Say hello." }), {
        onRetry: (notice) => Ref.update(notices, (current) => [...current, notice.attempt]),
      }).pipe(
        Stream.runCollect,
        Effect.provide(
          dynamicResponse((input) =>
            Effect.gen(function* () {
              const attempt = yield* Ref.getAndUpdate(attempts, (value) => value + 1)
              if (attempt < 10)
                return input.respond("busy", { status: 503, headers: { "retry-after-ms": "0" } })
              if (attempt === 10) {
                yield* idleStarted.open
                return input.respond(idleBody, { headers: { "content-type": "text/event-stream" } })
              }
              return input.respond(
                sseEvents(deltaChunk({ role: "assistant", content: "must not retry" }), finishChunk("stop")),
                { headers: { "content-type": "text/event-stream" } },
              )
            }),
          ),
        ),
        Effect.provideService(StreamIdleWatchdog, enabled),
        Effect.forkChild,
      )

      yield* idleStarted.await
      expect(yield* Ref.get(attempts)).toBe(11)
      yield* TestClock.adjust(100)

      const error = yield* Fiber.join(fiber).pipe(Effect.flip)
      expect(error).toMatchObject({ reason: { _tag: "Transport", kind: "StreamIdleTimeout" } })
      expect(yield* Ref.get(attempts)).toBe(11)
      expect(yield* Ref.get(notices)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    }),
  )
})
