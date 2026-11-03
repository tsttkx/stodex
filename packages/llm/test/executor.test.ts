import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Random, Ref, Stream } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Headers, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { LLM, LLMError, TransportReason } from "../src"
import { LLMClient, RequestExecutor } from "../src/route"
import * as OpenAIChat from "../src/protocols/openai-chat"
import { dynamicResponse } from "./lib/http"
import { deltaChunk, finishChunk } from "./lib/openai-chunks"
import { sseEvents, sseRaw } from "./lib/sse"
import { it } from "./lib/effect"

const request = HttpClientRequest.post("https://provider.test/v1/chat?api_key=secret&key=secret&debug=1").pipe(
  HttpClientRequest.setHeaders(Headers.fromInput({ authorization: "Bearer secret", "x-safe": "visible" })),
)

const secretRequest = HttpClientRequest.post("https://provider.test/v1/chat?api_key=query-secret-123&debug=1").pipe(
  HttpClientRequest.setHeaders(Headers.fromInput({ authorization: "Bearer header-secret-456" })),
)

const responsesLayer = (responses: ReadonlyArray<Response>) =>
  RequestExecutor.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const cursor = yield* Ref.make(0)
          return Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                const index = yield* Ref.getAndUpdate(cursor, (value) => value + 1)
                return HttpClientResponse.fromWeb(request, responses[index] ?? responses[responses.length - 1])
              }),
            ),
          )
        }),
      ),
    ),
  )

const countedResponsesLayer = (attempts: Ref.Ref<number>, responses: ReadonlyArray<Response>) =>
  RequestExecutor.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const cursor = yield* Ref.make(0)
          return Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                yield* Ref.update(attempts, (value) => value + 1)
                const index = yield* Ref.getAndUpdate(cursor, (value) => value + 1)
                return HttpClientResponse.fromWeb(request, responses[index] ?? responses[responses.length - 1])
              }),
            ),
          )
        }),
      ),
    ),
  )

const randomMidpoint = {
  nextDoubleUnsafe: () => 0.5,
  nextIntUnsafe: () => 0,
}

const expectLLMError = (error: unknown) => {
  expect(error).toBeInstanceOf(LLMError)
  if (!(error instanceof LLMError)) throw new Error("expected LLMError")
  return error
}

const errorHttp = (error: LLMError) => ("http" in error.reason ? error.reason.http : undefined)

describe("RequestExecutor", () => {
  it.effect("preserves a transport cause without exposing credentials", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(secretRequest, { state: RequestExecutor.makeRetryState(0) }).pipe(Effect.flip)
      expect(error.message).toContain("socket connection was closed unexpectedly")
      expect(error.message).not.toContain("header-secret-456")
      expect(error.message).toContain("<redacted>")
    }).pipe(
      Effect.provide(
        RequestExecutor.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause: new Error("socket connection was closed unexpectedly for header-secret-456"),
                    }),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )

  test("redacts custom sensitive headers from stream read errors", () => {
    const error = RequestExecutor.streamReadError(request, "fixture", new Error("read failed for visible"), ["x-safe"])
    expect(error.message).not.toContain("visible")
    expect(error.message).toContain("read failed for <redacted>")
  })

  it.effect("redacts query parameter secrets supplied outside the request URL", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(HttpClientRequest.post("https://provider.test/chat").pipe(
        HttpClientRequest.setUrlParam("key", "parameter-fixture-secret"),
      )).pipe(Effect.flip)
      expect(errorHttp(error)?.body).toBe("provider echoed <redacted>")
    }).pipe(Effect.provide(responsesLayer([
      new Response("provider echoed parameter-fixture-secret", { status: 400 }),
    ]))),
  )

  it.effect("redacts escaped quotes inside sensitive JSON response fields", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)
      expect(errorHttp(error)?.body).not.toContain("private-suffix")
      expect(errorHttp(error)?.body).toContain('"api_key":"<redacted>"')
    }).pipe(Effect.provide(responsesLayer([
      new Response(JSON.stringify({ api_key: 'prefix"private-suffix', safe: "visible" }), { status: 400 }),
    ]))),
  )

  it.effect("redacts custom sensitive request headers echoed in provider errors", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)
      expect(errorHttp(error)?.body).toBe("provider echoed <redacted>")
    }).pipe(
      Effect.provide(responsesLayer([new Response("provider echoed visible", { status: 400 })])),
      Effect.provideService(Headers.CurrentRedactedNames, ["x-safe"]),
    ),
  )

  it.effect("redacts URL credentials and echoes of them in provider diagnostics", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(HttpClientRequest.post("https://fixture-user:fixture-password@provider.test/chat")).pipe(Effect.flip)
      const diagnostic = JSON.stringify(error)
      expect(diagnostic).not.toContain("fixture-user")
      expect(diagnostic).not.toContain("fixture-password")
    }).pipe(Effect.provide(responsesLayer([
      new Response("rejected fixture-user:fixture-password", { status: 400 }),
    ]))),
  )

  it.effect("redacts request secrets from transport error descriptions", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(secretRequest, { state: RequestExecutor.makeRetryState(0) }).pipe(Effect.flip)
      expect(error.message).not.toContain("header-secret-456")
      expect(error.message).toContain("<redacted>")
    }).pipe(Effect.provide(RequestExecutor.layer.pipe(Layer.provide(Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({
        request, description: "transport rejected header-secret-456",
      }) }))),
    ))))),
  )

  it.effect("validates Claude retry configuration before creating a budget", () =>
    Effect.sync(() => {
      const previous = process.env.CLAUDE_CODE_MAX_RETRIES
      const watchdog = process.env.CLAUDE_CODE_RETRY_WATCHDOG
      try {
        delete process.env.CLAUDE_CODE_RETRY_WATCHDOG
        for (const [value, expected] of [
          ["invalid", 10],
          ["NaN", 10],
          ["-1", 10],
          ["0", 0],
          ["2e1", 15],
          ["1_2", 12],
        ] as const) {
          process.env.CLAUDE_CODE_MAX_RETRIES = value
          expect(RequestExecutor.getDefaultMaxRetries()).toBe(expected)
          expect(RequestExecutor.makeRetryState().remaining).toBe(expected)
        }
        process.env.CLAUDE_CODE_MAX_RETRIES = "4"
        expect(RequestExecutor.makeRetryState(Number.NaN).remaining).toBe(4)
        process.env.CLAUDE_CODE_RETRY_WATCHDOG = "true"
        delete process.env.CLAUDE_CODE_MAX_RETRIES
        expect(RequestExecutor.makeRetryState()).toMatchObject({ remaining: 300, persistent: true })
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CODE_MAX_RETRIES
        else process.env.CLAUDE_CODE_MAX_RETRIES = previous
        if (watchdog === undefined) delete process.env.CLAUDE_CODE_RETRY_WATCHDOG
        else process.env.CLAUDE_CODE_RETRY_WATCHDOG = watchdog
      }
    }),
  )

  for (const message of [
    "insufficient balance; payment required",
    "Your credit balance is too low",
    "gateway spend limit exceeded",
    "余额不足",
  ]) {
    it.effect(`does not retry exhausted credits: ${message}`, () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0)
        const error = yield* Effect.gen(function* () {
          const executor = yield* RequestExecutor.Service
          return yield* executor.execute(request).pipe(Effect.flip)
        }).pipe(
          Effect.provide(
            countedResponsesLayer(attempts, [
              new Response(message, { status: 429, headers: { "retry-after-ms": "0", "x-should-retry": "true" } }),
            ]),
          ),
        )
        expect(error.reason._tag).toBe("QuotaExceeded")
        expect(yield* Ref.get(attempts)).toBe(1)
      }),
    )
  }

  it.effect("does not reuse a malformed caller-owned retry budget", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        yield* executor
          .execute(request, {
            state: { maxRetries: NaN, remaining: NaN, attempt: 0, capacityFailures: 0 },
          })
          .pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("rate limit", { status: 429, headers: { "retry-after-ms": "0" } }),
          ]),
        ),
      )
      expect(yield* Ref.get(attempts)).toBe(1)
    }),
  )

  it.effect("times out a request before response headers arrive and cancels its transport", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const fiber = yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        return yield* executor
          .execute(request, { timeoutMs: 100, state: RequestExecutor.makeRetryState(0) })
          .pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          RequestExecutor.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() =>
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.ensuring(Deferred.succeed(stopped, undefined)),
                  ),
                ),
              ),
            ),
          ),
        ),
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* TestClock.adjust(100)
      const error = yield* Fiber.join(fiber)
      expect(error.reason).toMatchObject({ _tag: "Transport", kind: "Timeout" })
      expect(error.message).toContain("100ms")
      yield* Deferred.await(stopped)
    }),
  )

  it.effect("retries a first-byte timeout once with the longer retry window", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const cancelled = yield* Ref.make(0)
      const retrying = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const retried = yield* Deferred.make<void>()
      const fiber = yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        return yield* executor
          .execute(request, {
            timeoutMs: 10_000,
            firstByteTimeoutMs: 100,
            firstByteRetryTimeoutMs: 1000,
            state: RequestExecutor.makeRetryState(3),
            onRetry: () => Deferred.succeed(retrying, undefined),
          })
          .pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          RequestExecutor.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() =>
                  Effect.gen(function* () {
                    const attempt = yield* Ref.updateAndGet(attempts, (value) => value + 1)
                    yield* Deferred.succeed(attempt === 1 ? started : retried, undefined)
                    return yield* Effect.never.pipe(Effect.ensuring(Ref.update(cancelled, (value) => value + 1)))
                  }),
                ),
              ),
            ),
          ),
        ),
        Effect.provideService(Random.Random, randomMidpoint),
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* TestClock.adjust(100)
      yield* Deferred.await(retrying)
      yield* TestClock.adjust(563)
      yield* Deferred.await(retried)
      yield* TestClock.adjust(999)
      expect(yield* Ref.get(cancelled)).toBe(1)
      yield* TestClock.adjust(1)
      const error = yield* Fiber.join(fiber)
      expect(error.reason).toMatchObject({ _tag: "Transport", kind: "FirstByteTimeout" })
      expect(yield* Ref.get(attempts)).toBe(2)
      expect(yield* Ref.get(cancelled)).toBe(2)
    }),
  )

  it.effect("classifies context overflow responses", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "InvalidRequest", classification: "context-overflow" })
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response('{"error":{"code":"context_length_exceeded","message":"prompt too long"}}', {
            status: 400,
          }),
        ]),
      ),
    ),
  )

  it.effect("does not classify generic HTTP 413 payload errors as context overflow", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "InvalidRequest" })
      expect("classification" in error.reason ? error.reason.classification : undefined).toBeUndefined()
    }).pipe(Effect.provide(responsesLayer([new Response("request too large", { status: 413 })]))),
  )

  it.effect("does not classify ordinary invalid requests as context overflow", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "InvalidRequest" })
      expect("classification" in error.reason ? error.reason.classification : undefined).toBeUndefined()
    }).pipe(Effect.provide(responsesLayer([new Response("invalid parameter", { status: 400 })]))),
  )

  it.effect("returns redacted diagnostics for retryable rate limits", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error).toMatchObject({
        retryable: true,
        retryAfterMs: 0,
        reason: {
          _tag: "RateLimit",
          rateLimit: { retryAfterMs: 0 },
          http: {
            requestId: "req_123",
            request: {
              method: "POST",
              url: "https://provider.test/v1/chat?api_key=%3Credacted%3E&key=%3Credacted%3E&debug=1",
              headers: { authorization: "<redacted>", "x-safe": "visible" },
            },
            response: {
              status: 429,
              headers: {
                "retry-after-ms": "0",
                "x-request-id": "req_123",
                "x-api-key": "<redacted>",
              },
            },
          },
        },
      })
      expect(errorHttp(error)?.body).toBe("rate limited")
    }).pipe(
      Effect.provide(
        responsesLayer(
          Array.from(
            { length: 11 },
            () =>
              new Response("rate limited", {
                status: 429,
                headers: { "retry-after-ms": "0", "x-request-id": "req_123", "x-api-key": "secret" },
              }),
          ),
        ),
      ),
    ),
  )

  it.effect("honors current redacted header names in diagnostics", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(errorHttp(error)?.request.headers["x-safe"]).toBe("<redacted>")
      expect(errorHttp(error)?.response?.headers["x-safe"]).toBe("<redacted>")
    }).pipe(
      Effect.provide(responsesLayer([new Response("bad", { status: 400, headers: { "x-safe": "response-secret" } })])),
      Effect.provideService(Headers.CurrentRedactedNames, ["x-safe"]),
    ),
  )

  it.effect("extracts OpenAI-style rate-limit diagnostics", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "RateLimit" })
      expect(error.reason._tag === "RateLimit" ? error.reason.rateLimit : undefined).toEqual({
        retryAfterMs: 0,
        limit: { requests: "500", tokens: "30000" },
        remaining: { requests: "499", tokens: "29900" },
        reset: { requests: "1s", tokens: "10s" },
      })
    }).pipe(
      Effect.provide(
        responsesLayer(
          Array.from(
            { length: 11 },
            () =>
              new Response("rate limited", {
                status: 429,
                headers: {
                  "retry-after-ms": "0",
                  "x-ratelimit-limit-requests": "500",
                  "x-ratelimit-limit-tokens": "30000",
                  "x-ratelimit-remaining-requests": "499",
                  "x-ratelimit-remaining-tokens": "29900",
                  "x-ratelimit-reset-requests": "1s",
                  "x-ratelimit-reset-tokens": "10s",
                },
              }),
          ),
        ),
      ),
    ),
  )

  it.effect("extracts Anthropic-style rate-limit diagnostics", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "ProviderInternal" })
      expect(errorHttp(error)?.rateLimit).toEqual({
        retryAfterMs: 0,
        limit: { requests: "100", "input-tokens": "10000" },
        remaining: { requests: "12", "input-tokens": "9000" },
        reset: { requests: "2026-05-06T12:00:00Z", "input-tokens": "2026-05-06T12:00:10Z" },
      })
    }).pipe(
      Effect.provide(
        responsesLayer(
          Array.from(
            { length: 11 },
            () =>
              new Response("overloaded", {
                status: 529,
                headers: {
                  "retry-after-ms": "0",
                  "anthropic-ratelimit-requests-limit": "100",
                  "anthropic-ratelimit-requests-remaining": "12",
                  "anthropic-ratelimit-requests-reset": "2026-05-06T12:00:00Z",
                  "anthropic-ratelimit-input-tokens-limit": "10000",
                  "anthropic-ratelimit-input-tokens-remaining": "9000",
                  "anthropic-ratelimit-input-tokens-reset": "2026-05-06T12:00:10Z",
                },
              }),
          ),
        ),
      ),
    ),
  )

  it.effect("retries retryable status responses before returning the stream", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const response = yield* executor.execute(request)

      expect(response.status).toBe(200)
      expect(yield* response.text).toBe("ok")
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response("busy", { status: 503, headers: { "retry-after-ms": "0" } }),
          new Response("ok", { status: 200 }),
        ]),
      ),
    ),
  )

  it.effect("reports retry attempts to the caller before waiting", () =>
    Effect.gen(function* () {
      const notices = yield* Ref.make<ReadonlyArray<{ attempt: number; maxRetries: number; delayMs: number }>>([])
      const executor = yield* RequestExecutor.Service
      const response = yield* executor.execute(request, {
        onRetry: (notice) =>
          Ref.update(notices, (current) => [
            ...current,
            { attempt: notice.attempt, maxRetries: notice.maxRetries, delayMs: notice.delayMs },
          ]),
      })

      expect(response.status).toBe(200)
      expect(yield* Ref.get(notices)).toEqual([{ attempt: 1, maxRetries: 10, delayMs: 0 }])
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response("busy", { status: 503, headers: { "retry-after-ms": "0" } }),
          new Response("ok", { status: 200 }),
        ]),
      ),
    ),
  )

  it.effect("honors CLAUDE_CODE_MAX_RETRIES", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.env.CLAUDE_CODE_MAX_RETRIES
        process.env.CLAUDE_CODE_MAX_RETRIES = "2"
        return previous
      }),
      () => Effect.sync(() => expect(RequestExecutor.getDefaultMaxRetries()).toBe(2)),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.CLAUDE_CODE_MAX_RETRIES
          else process.env.CLAUDE_CODE_MAX_RETRIES = previous
        }),
    ),
  )

  it.effect("threads retry observers through the LLM stream transport", () =>
    Effect.gen(function* () {
      const notices = yield* Ref.make<ReadonlyArray<number>>([])
      const model = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1" } })
        .model({ id: "gpt-4o-mini" })
      const cursor = yield* Ref.make(0)
      const events = yield* LLMClient.stream(LLM.request({ model, prompt: "Say hello." }), {
        onRetry: (notice) => Ref.update(notices, (current) => [...current, notice.attempt]),
      }).pipe(
        Stream.runCollect,
        Effect.provide(
          dynamicResponse((input) =>
            Effect.gen(function* () {
              const index = yield* Ref.getAndUpdate(cursor, (value) => value + 1)
              if (index === 0) return input.respond("busy", { status: 503, headers: { "retry-after-ms": "0" } })
              return input.respond(
                sseEvents(deltaChunk({ role: "assistant", content: "Hello" }), finishChunk("stop")),
                {
                  headers: { "content-type": "text/event-stream" },
                },
              )
            }),
          ),
        ),
      )

      expect(Array.from(events).some((event) => event.type === "finish")).toBe(true)
      expect(yield* Ref.get(notices)).toEqual([1])
    }),
  )

  it.effect("marks 408, 409, 504, and 529 status responses retryable", () =>
    Effect.gen(function* () {
      const failWith = (status: number) =>
        Effect.gen(function* () {
          const executor = yield* RequestExecutor.Service
          const error = yield* executor.execute(request).pipe(Effect.flip)

          expectLLMError(error)
          expect(error.reason).toMatchObject({ _tag: "ProviderInternal", status })
          expect(error.retryable).toBe(true)
        }).pipe(
          Effect.provide(
            responsesLayer(
              Array.from(
                { length: 11 },
                () =>
                  new Response("retry", {
                    status,
                    headers: { "retry-after-ms": "0" },
                  }),
              ),
            ),
          ),
        )

      yield* failWith(408)
      yield* failWith(409)
      yield* failWith(504)
      yield* failWith(529)
    }),
  )

  it.effect("does not amplify 529 retries for Claude background query sources", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      return yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const error = yield* executor.execute(request, { querySource: "generate_session_title" }).pipe(Effect.flip)

        expectLLMError(error)
        expect(error.reason).toMatchObject({ _tag: "ProviderInternal", status: 529 })
        expect(yield* Ref.get(attempts)).toBe(1)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("overloaded", { status: 529, headers: { "retry-after-ms": "0" } }),
            new Response("must not be reached", { status: 200 }),
          ]),
        ),
      )
    }),
  )

  it.effect("retries named built-in work agents on 529", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      return yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const response = yield* executor.execute(request, { querySource: "agent:builtin:general" })

        expect(response.status).toBe(200)
        expect(yield* Ref.get(attempts)).toBe(2)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("overloaded", {
              status: 529,
              headers: { "retry-after-ms": "0", "x-should-retry": "true" },
            }),
            new Response("recovered", { status: 200 }),
          ]),
        ),
      )
    }),
  )

  it.effect("stops foreground 529 retries on the third capacity failure", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      return yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const error = yield* executor.execute(request, { querySource: "repl_main_thread" }).pipe(Effect.flip)

        expectLLMError(error)
        expect(error.reason).toMatchObject({ _tag: "ProviderInternal", status: 529 })
        expect(yield* Ref.get(attempts)).toBe(3)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(
            attempts,
            Array.from(
              { length: 4 },
              () => new Response("overloaded", { status: 529, headers: { "retry-after-ms": "0" } }),
            ),
          ),
        ),
      )
    }),
  )

  it.effect("honors explicit provider retry headers", () =>
    Effect.gen(function* () {
      const deniedAttempts = yield* Ref.make(0)
      const allowedAttempts = yield* Ref.make(0)
      const denied = yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        return yield* executor.execute(request).pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(deniedAttempts, [
            new Response("do not retry", {
              status: 503,
              headers: { "retry-after-ms": "0", "x-should-retry": "false" },
            }),
            new Response("must not be reached", { status: 200 }),
          ]),
        ),
      )
      const allowed = yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const fiber = yield* executor.execute(request).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* TestClock.adjust(625)
        return yield* Fiber.join(fiber)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(allowedAttempts, [
            new Response("retry this invalid request", {
              status: 400,
              headers: { "retry-after-ms": "0", "x-should-retry": "true" },
            }),
            new Response("ok", { status: 200 }),
          ]),
        ),
      )

      expectLLMError(denied)
      expect(yield* Ref.get(deniedAttempts)).toBe(1)
      expect(allowed.status).toBe(200)
      expect(yield* Ref.get(allowedAttempts)).toBe(2)
    }),
  )

  it.effect("classifies transport failures as retryable like Claude API connection errors", () =>
    Effect.sync(() => {
      const error = new LLMError({
        module: "RequestExecutor",
        method: "execute",
        reason: new TransportReason({ message: "connection reset" }),
      })
      expect(error.retryable).toBe(true)
    }),
  )

  it.effect("does not replay a stream after it emitted output", () =>
    Effect.gen(function* () {
      const error = new LLMError({
        module: "RequestExecutor",
        method: "stream",
        reason: new TransportReason({ message: "idle after partial output", kind: "StreamIdleTimeout" }),
      })
      let attempts = 0
      const failure = yield* RequestExecutor.retryStreamFailures(
        () => {
          attempts++
          return Stream.make("partial").pipe(Stream.concat(Stream.fail(error)))
        },
        () => true,
        { state: RequestExecutor.makeRetryState(10) },
      ).pipe(Stream.runCollect, Effect.flip)

      expect(failure).toBe(error)
      expect(attempts).toBe(1)
    }),
  )

  it.effect("does not retry non-retryable status responses and truncates large bodies", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "Authentication" })
      expect(error.retryable).toBe(false)
      expect(errorHttp(error)?.bodyTruncated).toBe(true)
      expect(errorHttp(error)?.body).toHaveLength(16_384)
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response("x".repeat(20_000), { status: 401 }),
          new Response("should not retry", { status: 200 }),
        ]),
      ),
    ),
  )

  it.effect("redacts common secret fields in response bodies", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(request).pipe(Effect.flip)

      expectLLMError(error)
      expect(errorHttp(error)?.body).toContain('"key":"<redacted>"')
      expect(errorHttp(error)?.body).toContain("api_key=<redacted>")
      expect(errorHttp(error)?.body).not.toContain("body-secret")
      expect(errorHttp(error)?.body).not.toContain("query-secret")
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response('{"error":{"message":"bad","key":"body-secret","detail":"api_key=query-secret"}}', {
            status: 400,
          }),
        ]),
      ),
    ),
  )

  it.effect("redacts echoed request secret values in response bodies", () =>
    Effect.gen(function* () {
      const executor = yield* RequestExecutor.Service
      const error = yield* executor.execute(secretRequest).pipe(Effect.flip)

      expectLLMError(error)
      expect(errorHttp(error)?.body).toContain("provider echoed <redacted>")
      expect(errorHttp(error)?.body).toContain("authorization <redacted>")
      expect(errorHttp(error)?.body).not.toContain("query-secret-123")
      expect(errorHttp(error)?.body).not.toContain("header-secret-456")
    }).pipe(
      Effect.provide(
        responsesLayer([
          new Response("provider echoed query-secret-123 and authorization header-secret-456", { status: 400 }),
        ]),
      ),
    ),
  )

  it.effect("honors Retry-After delta seconds before retrying", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      return yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const fiber = yield* executor.execute(request).pipe(Effect.forkChild)

        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(1)

        yield* TestClock.adjust(1_999)
        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(1)

        yield* TestClock.adjust(1)
        const response = yield* Fiber.join(fiber)

        expect(response.status).toBe(200)
        expect(yield* Ref.get(attempts)).toBe(2)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("busy", { status: 503, headers: { "retry-after": "2" } }),
            new Response("ok", { status: 200 }),
          ]),
        ),
      )
    }),
  )

  it.effect("interrupts retry backoff without sending another request", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const retrying = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const fiber = yield* executor
          .execute(request, {
            onRetry: () => Deferred.succeed(retrying, undefined),
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(retrying)
        expect(yield* Ref.get(attempts)).toBe(1)
        yield* Fiber.interrupt(fiber)
        yield* TestClock.adjust(120_000)
        expect(yield* Ref.get(attempts)).toBe(1)
        expect(yield* Fiber.await(fiber)).toMatchObject({ _tag: "Failure" })
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("busy", { status: 503, headers: { "retry-after": "60" } }),
            new Response("should not execute", { status: 200 }),
          ]),
        ),
      )
    }),
  )

  it.effect("uses exponential jittered delay when retry-after is absent", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      return yield* Effect.gen(function* () {
        const executor = yield* RequestExecutor.Service
        const fiber = yield* executor.execute(request).pipe(Effect.forkChild)

        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(1)

        yield* TestClock.adjust(562)
        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(1)

        yield* TestClock.adjust(1)
        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(2)

        yield* TestClock.adjust(1_124)
        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(2)

        yield* TestClock.adjust(1)
        yield* Effect.yieldNow
        expect(yield* Ref.get(attempts)).toBe(3)
        yield* Fiber.interrupt(fiber)
      }).pipe(
        Effect.provide(
          countedResponsesLayer(attempts, [
            new Response("busy", { status: 503 }),
            new Response("still busy", { status: 503 }),
            new Response("done retrying", { status: 503 }),
          ]),
        ),
      )
    }).pipe(Effect.provideService(Random.Random, randomMidpoint)),
  )

  it.effect("does not retry after a successful response reaches stream parsing", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const model = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1" } })
        .model({ id: "gpt-4o-mini" })
      const error = yield* LLMClient.generate(LLM.request({ model, prompt: "Say hello." })).pipe(
        Effect.provide(
          dynamicResponse((input) =>
            Ref.update(attempts, (value) => value + 1).pipe(
              Effect.as(
                input.respond(
                  sseRaw(
                    `data: ${JSON.stringify(deltaChunk({ role: "assistant", content: "Hello" }))}`,
                    "data: not-json",
                  ),
                  { headers: { "content-type": "text/event-stream" } },
                ),
              ),
            ),
          ),
        ),
        Effect.flip,
      )

      expectLLMError(error)
      expect(error.reason).toMatchObject({ _tag: "InvalidProviderOutput" })
      expect(yield* Ref.get(attempts)).toBe(1)
    }),
  )
})
