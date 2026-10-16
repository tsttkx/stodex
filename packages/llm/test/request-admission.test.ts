import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { LLM, LLMEvent } from "../src"
import { OpenAIChat } from "../src/protocols"
import { Auth, LLMClient, RequestAdmission, RequestExecutor } from "../src/route"
import { testEffect } from "./lib/effect"
import { dynamicResponse } from "./lib/http"
import { deltaChunk, finishChunk } from "./lib/openai-chunks"
import { sseEvents } from "./lib/sse"

const model = OpenAIChat.route
  .with({
    auth: Auth.bearer(Auth.value("credential")),
    endpoint: { baseURL: "https://admission.test/v1" },
    http: { concurrency: { max: 1 } },
  })
  .model({ id: "test" })
const request = LLM.request({ model, prompt: "Hello" })
const it = testEffect(Layer.empty)

it.live("HTTP and SSE retries each release the closed attempt before reacquiring", () =>
  Effect.gen(function* () {
    const order: string[] = []
    const state = { count: 0, active: 0 }
    const service: RequestAdmission.Interface = {
      acquire: (input) =>
        Effect.sync(() => {
          expect(input.headers.authorization).toBe("Bearer credential")
          expect(input.policy?.max).toBe(1)
          expect(state.active++).toBe(0)
          order.push("acquire")
          return {
            finish: (outcome) =>
              Effect.sync(() => {
                order.push(`release:${outcome.type}`)
                state.active--
              }),
          }
        }),
    }
    const runtime = dynamicResponse((input) =>
      Effect.sync(() => {
        const index = state.count++
        order.push(`request:${index}`)
        expect(input.text).not.toContain("concurrency")
        if (index === 0)
          return input.respond('{"error":{"message":"unavailable"}}', {
            status: 503,
            headers: { "retry-after-ms": "0" },
          })
        const body =
          index === 1
            ? [{ error: { type: "gateway_concurrency_limit", message: "Concurrency limit exceeded for user" } }]
            : [deltaChunk({ content: "OK" }), finishChunk("stop")]
        const wire = new TextEncoder().encode(sseEvents(...body))
        return input.respond(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(wire)
              if (index === 2) controller.close()
            },
            cancel() {
              order.push(`close:${index}`)
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }),
    )
    const events = yield* LLMClient.stream(request, {
      onRetry: () =>
        Effect.sync(() => {
          expect(state.active).toBe(0)
          order.push("retry")
        }),
    }).pipe(
      Stream.runCollect,
      Effect.provide(runtime.pipe(Layer.provide(Layer.succeed(RequestAdmission.Service, service)))),
      Effect.provideService(RequestExecutor.RetryLimit, 2),
      Effect.timeout("5 seconds"),
      Effect.tapCause(() => Effect.logError(order)),
    )
    expect(
      events
        .filter(LLMEvent.is.textDelta)
        .map((event) => event.text)
        .join(""),
    ).toBe("OK")
    expect(state.count).toBe(3)
    expect(state.active).toBe(0)
    expect(order).toEqual([
      "acquire",
      "request:0",
      "release:error",
      "retry",
      "acquire",
      "request:1",
      "close:1",
      "release:error",
      "retry",
      "acquire",
      "request:2",
      "release:success",
    ])
  }),
)

it.live("interrupting an active stream closes its body before releasing the permit and never retries", () =>
  Effect.gen(function* () {
    const order: string[] = []
    const started = yield* Deferred.make<void>()
    const service: RequestAdmission.Interface = {
      acquire: () =>
        Effect.sync(() => {
          order.push("acquire")
          return {
            finish: (outcome) =>
              Effect.sync(() => {
                order.push(`release:${outcome.type}`)
              }),
          }
        }),
    }
    const runtime = dynamicResponse((input) =>
      Effect.sync(() => {
        order.push("request")
        return input.respond(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseEvents(deltaChunk({ content: "Partial" }))))
            },
            cancel() {
              order.push("close")
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }),
    ).pipe(Layer.provide(Layer.succeed(RequestAdmission.Service, service)))
    const fiber = yield* LLMClient.stream(request).pipe(
      Stream.tap((event) => (LLMEvent.is.textDelta(event) ? Deferred.succeed(started, undefined) : Effect.void)),
      Stream.runDrain,
      Effect.provide(runtime),
      Effect.forkChild,
    )
    yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    expect(order).toEqual(["acquire", "request", "close", "release:cancelled"])
  }),
)
