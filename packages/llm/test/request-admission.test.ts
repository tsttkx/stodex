import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { LLM, LLMEvent, LLMError, TransportReason } from "../src"
import { OpenAIChat } from "../src/protocols"
import { Auth, LLMClient, RequestAdmission, RequestExecutor } from "../src/route"
import { testEffect } from "./lib/effect"
import { dynamicResponse } from "./lib/http"
import { deltaChunk, finishChunk } from "./lib/openai-chunks"
import { sseEvents } from "./lib/sse"
import { retryProviderStream } from "../src/route/retry"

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

it.live("maintenance discards partial output on yield, closes before readmission, and resumes without a retry", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const preempt = yield* Deferred.make<void>()
    const order: string[] = []
    const state = { attempts: 0, admissions: 0, retries: 0 }
    const service: RequestAdmission.Interface = {
      acquire: () =>
        Effect.sync(() => {
          const index = ++state.admissions
          order.push(`acquire:${index}`)
          return {
            preempt: index === 1 ? Deferred.await(preempt) : Effect.never,
            finish: (outcome) =>
              Effect.sync(() => {
                order.push(`release:${index}:${outcome.type}`)
              }),
          }
        }),
    }
    const runtime = dynamicResponse((input) =>
      Effect.sync(() => {
        const index = ++state.attempts
        order.push(`request:${index}`)
        return input.respond(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(sseEvents(deltaChunk({ content: index === 1 ? "discard" : "kept" }))),
              )
              if (index !== 1) {
                controller.enqueue(new TextEncoder().encode(sseEvents(finishChunk("stop"))))
                controller.close()
              }
            },
            cancel() {
              order.push(`close:${index}`)
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }).pipe(Effect.tap(() => Deferred.succeed(started, undefined))),
    ).pipe(Layer.provide(Layer.succeed(RequestAdmission.Service, service)))
    const published: LLMEvent[] = []
    const work = yield* LLMClient.stream(request, {
      onRetry: () =>
        Effect.sync(() => {
          state.retries++
        }),
    }).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          published.push(event)
        }),
      ),
      Effect.provide(runtime),
      Effect.forkChild,
    )
    yield* Deferred.await(started)
    yield* Effect.sleep(10)
    expect(published).toEqual([])
    yield* Deferred.succeed(preempt, undefined)
    yield* Fiber.join(work)
    expect(
      published
        .filter(LLMEvent.is.textDelta)
        .map((event) => event.text)
        .join(""),
    ).toBe("kept")
    expect(state.retries).toBe(0)
    expect(order).toEqual([
      "acquire:1",
      "request:1",
      "close:1",
      "release:1:cancelled",
      "acquire:2",
      "request:2",
      "release:2:success",
    ])
  }),
)

it.live("buffered maintenance retains useful output on a real failure and does not replay it", () =>
  Effect.gen(function* () {
    const events: LLMEvent[] = []
    const state = { attempts: 0 }
    const service: RequestAdmission.Interface = {
      acquire: () => Effect.succeed({ preempt: Effect.never, finish: () => Effect.void }),
    }
    const failure = new LLMError({
      module: "test",
      method: "read",
      reason: new TransportReason({ message: "connection lost" }),
    })
    const result = yield* retryProviderStream(
      () =>
        RequestAdmission.stream(
          () => {
            state.attempts++
            return Stream.concat(Stream.make(LLMEvent.textDelta({ id: "text", text: "partial" })), Stream.fail(failure))
          },
          { url: "https://admission.test/v1", headers: {} },
          request,
          service,
        ),
      request,
      {
        http: RequestExecutor.Service.of({ execute: () => Effect.die("Unexpected HTTP call") }),
      },
    ).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          events.push(event)
        }),
      ),
      Effect.result,
    )
    expect(state.attempts).toBe(1)
    expect(events.filter(LLMEvent.is.textDelta).map((event) => event.text)).toEqual(["partial"])
    expect(result._tag).toBe("Failure")
  }),
)

it.live("yielded maintenance never publishes old tools and releases capacity before publishing replacement tools", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const preempt = yield* Deferred.make<void>()
    const state = { active: 0, attempts: 0 }
    const tools: string[] = []
    const service: RequestAdmission.Interface = {
      acquire: () =>
        Effect.sync(() => {
          state.active++
          return {
            preempt: state.attempts === 0 ? Deferred.await(preempt) : Effect.never,
            finish: () =>
              Effect.sync(() => {
                state.active--
              }),
          }
        }),
    }
    const work = yield* RequestAdmission.stream(
      () => {
        const index = ++state.attempts
        const tool = LLMEvent.toolCall({ id: `call-${index}`, name: "edit", input: {} })
        return index === 1
          ? Stream.concat(
              Stream.make(tool),
              Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
            )
          : Stream.make(tool, LLMEvent.finish({ reason: "tool-calls" }))
      },
      { url: "https://admission.test/v1", headers: {} },
      request,
      service,
    ).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (!LLMEvent.is.toolCall(event)) return
          expect(state.active).toBe(0)
          tools.push(event.id)
        }),
      ),
      Effect.forkChild,
    )
    yield* Deferred.await(started)
    expect(tools).toEqual([])
    yield* Deferred.succeed(preempt, undefined)
    yield* Fiber.join(work)
    expect(tools).toEqual(["call-2"])
    expect(state.active).toBe(0)
  }),
)

it.live("cancelling maintenance while it requeues after yielding neither publishes nor restarts it", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const preempt = yield* Deferred.make<void>()
    const queued = yield* Deferred.make<void>()
    const state = { admissions: 0, attempts: 0, released: 0, removed: false }
    const service: RequestAdmission.Interface = {
      acquire: () =>
        Effect.gen(function* () {
          if (++state.admissions > 1) {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                state.removed = true
              }),
            )
            yield* Deferred.succeed(queued, undefined)
            yield* Effect.never
          }
          return {
            preempt: Deferred.await(preempt),
            finish: () =>
              Effect.sync(() => {
                state.released++
              }),
          }
        }),
    }
    const work = yield* RequestAdmission.stream(
      () => {
        state.attempts++
        return Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
      },
      { url: "https://admission.test/v1", headers: {} },
      request,
      service,
    ).pipe(Stream.runDrain, Effect.forkChild)
    yield* Deferred.await(started)
    yield* Deferred.succeed(preempt, undefined)
    yield* Deferred.await(queued)
    yield* Fiber.interrupt(work)
    expect(state).toEqual({ admissions: 2, attempts: 1, released: 1, removed: true })
  }),
)
