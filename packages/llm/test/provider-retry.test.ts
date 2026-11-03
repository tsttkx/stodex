import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue, Random, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LLM, LLMError, LLMEvent } from "../src"
import type { QuerySource } from "../src/schema"
import { AnthropicMessages, OpenAIChat, OpenAIResponses } from "../src/protocols"
import { Auth, LLMClient, RequestExecutor } from "../src/route"
import type { RetryNotice } from "../src/route/executor"
import { it } from "./lib/effect"
import { dynamicResponse } from "./lib/http"
import { deltaChunk, finishChunk } from "./lib/openai-chunks"
import { sseRaw } from "./lib/sse"

const protocols = [
  {
    name: "Chat",
    model: OpenAIChat.route
      .with({ auth: Auth.none, endpoint: { baseURL: "https://retry.test/v1" } })
      .model({ id: "retry-model" }),
    metadata: [deltaChunk({ role: "assistant", content: "" })],
    text: [deltaChunk({ content: "Partial" })],
    reasoning: [deltaChunk({ reasoning_content: "Thinking" })],
    toolStart: [
      deltaChunk({ tool_calls: [{ index: 0, id: "call_partial", function: { name: "lookup", arguments: "" } }] }),
    ],
    tool: [
      deltaChunk({ tool_calls: [{ index: 0, id: "call_partial", function: { name: "lookup", arguments: '{"q":' } }] }),
    ],
    success: [deltaChunk({ content: "Hello" }), finishChunk("stop")],
    error: (code = "server_error", message = "Our servers are currently overloaded. Please try again later.") => ({
      error: { type: code, code, message },
    }),
  },
  {
    name: "Responses",
    model: OpenAIResponses.route
      .with({ auth: Auth.none, endpoint: { baseURL: "https://retry.test/v1" } })
      .model({ id: "retry-model" }),
    metadata: [
      { type: "response.created", response: { id: "response_old", status: "in_progress" } },
      { type: "response.output_text.delta", item_id: "text_old", delta: "" },
    ],
    text: [{ type: "response.output_text.delta", item_id: "text_partial", delta: "Partial" }],
    reasoning: [{ type: "response.reasoning_summary_text.delta", item_id: "reasoning_partial", delta: "Thinking" }],
    toolStart: [
      {
        type: "response.output_item.added",
        item: { type: "function_call", id: "tool_partial", call_id: "call_partial", name: "lookup", arguments: "" },
      },
    ],
    tool: [
      {
        type: "response.output_item.added",
        item: { type: "function_call", id: "tool_partial", call_id: "call_partial", name: "lookup", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "tool_partial", delta: '{"q":' },
    ],
    success: [
      { type: "response.output_text.delta", item_id: "text_success", delta: "Hello" },
      {
        type: "response.completed",
        response: { id: "response_success", status: "completed", usage: { input_tokens: 3, output_tokens: 1 } },
      },
    ],
    error: (code = "server_error", message = "Our servers are currently overloaded. Please try again later.") => ({
      type: "response.failed",
      response: { id: "response_old", error: { code, message } },
    }),
  },
  {
    name: "Messages",
    model: AnthropicMessages.route
      .with({ auth: Auth.none, endpoint: { baseURL: "https://retry.test/v1" } })
      .model({ id: "claude-sonnet-4-5" }),
    metadata: [
      { type: "message_start", message: { id: "message_old", usage: { input_tokens: 1000 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "" } },
    ],
    text: [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial" } },
    ],
    reasoning: [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thinking" } },
    ],
    toolStart: [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "call_partial", name: "lookup", input: {} },
      },
    ],
    tool: [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "call_partial", name: "lookup", input: {} },
      },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"q":' } },
    ],
    success: [
      { type: "message_start", message: { id: "message_success", usage: { input_tokens: 3 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ],
    error: (code = "overloaded_error", message = "Our servers are currently overloaded. Please try again later.") => ({
      type: "error",
      error: { type: code, message },
    }),
  },
]

type ResponseStep = {
  chunks?: readonly unknown[]
  status?: number
  body?: string
  raw?: string
  rawChunks?: readonly string[]
  reset?: boolean
  resetMessage?: (authorization: string | undefined) => string
  open?: boolean
}

// Each response is read through the real HTTP transport and protocol parser.
// Pull one wire frame at a time so a later reset cannot discard the earlier
// queued chunks before the parser has seen them.
function exercise(
  protocol: (typeof protocols)[number],
  script: readonly ResponseStep[],
  options: { limit?: number; source?: QuerySource } = {},
) {
  return Effect.gen(function* () {
    const delays = yield* Queue.unbounded<number>()
    const observed = {
      requests: [] as string[],
      notices: [] as RetryNotice[],
      canceled: [] as number[],
      lifecycle: [] as string[],
      events: [] as LLMEvent[],
    }
    const fiber = yield* LLMClient.stream(
      LLM.request({ model: protocol.model, prompt: "Say hello.", querySource: options.source }),
      {
        onRetry: (notice) =>
          Effect.sync(() => {
            observed.notices.push(notice)
          }).pipe(Effect.andThen(Queue.offer(delays, notice.delayMs)), Effect.asVoid),
      },
    ).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          observed.events.push(event)
        }),
      ),
      Stream.runCollect,
      Effect.exit,
      Effect.provide(
        dynamicResponse((input) =>
          Effect.sync(() => {
            const index = observed.requests.length
            observed.requests.push(input.text)
            observed.lifecycle.push(`request:${index}`)
            const step = script[index]
            if (!step) return input.respond("Unexpected extra request", { status: 400 })
            if (step.status)
              return input.respond(step.body ?? "Provider unavailable", {
                status: step.status,
                headers: { "retry-after-ms": "0" },
              })
            const chunks =
              step.rawChunks !== undefined
                ? step.rawChunks.map((chunk) => new TextEncoder().encode(chunk))
                : step.raw === undefined
                ? (step.chunks ?? []).map((chunk) => new TextEncoder().encode(sseRaw(`data: ${JSON.stringify(chunk)}`)))
                : [new TextEncoder().encode(step.raw)]
            return input.respond(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  const chunk = chunks.shift()
                  if (chunk) {
                    controller.enqueue(chunk)
                    return
                  }
                  if (step.reset) {
                    controller.error(
                      new Error(step.resetMessage?.(input.request.headers.authorization) ?? "connection reset by peer"),
                    )
                    return
                  }
                  if (!step.open) controller.close()
                },
                cancel() {
                  observed.canceled.push(index)
                  observed.lifecycle.push(`cancel:${index}`)
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            )
          }),
        ),
      ),
      Effect.provideService(RequestExecutor.RetryLimit, options.limit ?? 2),
      Effect.provideService(Random.Random, { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 }),
      Effect.forkChild,
    )
    // Finish wins even when the old implementation emits an error without a
    // retry notice, so a regression fails assertions instead of hanging.
    const exit = yield* Effect.raceFirst(
      Fiber.join(fiber),
      Queue.take(delays).pipe(
        Effect.flatMap((delay) => TestClock.adjust(delay)),
        Effect.forever,
      ),
    )
    return { ...observed, exit }
  })
}

function expectSuccess(result: Effect.Success<ReturnType<typeof exercise>>, attempts: number) {
  expect(Exit.isSuccess(result.exit)).toBe(true)
  expect(result.requests).toHaveLength(attempts)
  expect(new Set(result.requests).size).toBe(1)
  expect(
    result.events
      .filter(LLMEvent.is.textDelta)
      .map((event) => event.text)
      .join(""),
  ).toBe("Hello")
  expect(result.events.filter(LLMEvent.is.stepStart)).toHaveLength(1)
  expect(result.events.filter(LLMEvent.is.finish)).toHaveLength(1)
  expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(0)
  expect(JSON.stringify(result.events)).not.toContain("response_old")
  const finish = result.events.find(LLMEvent.is.finish)
  if (finish?.usage) expect(finish.usage.inputTokens).toBe(3)
}

describe("provider retries through real transport and protocol", () => {
  it.effect("auto-mode status and partial-stream retries share one finite budget", () =>
    Effect.gen(function* () {
      const protocol = protocols[1]!
      const result = yield* exercise(
        protocol,
        [
          { status: 503 },
          { chunks: protocol.reasoning, reset: true },
          { chunks: protocol.tool, reset: true },
          { chunks: protocol.success },
        ],
        { source: "auto_mode", limit: 2 },
      )
      expect(Exit.isFailure(result.exit)).toBe(true)
      expect(result.requests).toHaveLength(3)
      expect(new Set(result.requests).size).toBe(1)
      expect(result.notices.map((notice) => notice.attempt)).toEqual([1, 2])
      expect(result.events).toEqual([])
    }),
  )

  it.effect("auto-mode retries partial Responses EOF but not a completed invalid-request error", () =>
    Effect.gen(function* () {
      const protocol = protocols[1]!
      const result = yield* exercise(protocol, [{ chunks: protocol.reasoning }, { chunks: protocol.success }], {
        source: "auto_mode",
      })
      expectSuccess(result, 2)
      const denied = yield* exercise(
        protocol,
        [
          { chunks: [...protocol.reasoning, protocol.error("invalid_request_error", "Unsupported request")] },
          { chunks: protocol.success },
        ],
        { source: "auto_mode" },
      )
      expect(denied.requests).toHaveLength(1)
      expect(denied.notices).toEqual([])
      expect(denied.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
    }),
  )

  for (const protocol of protocols) {
    for (const content of ["reasoning", "tool"] as const) {
      it.effect(`${protocol.name} retries an incomplete auto-mode classification after ${content}`, () =>
        Effect.gen(function* () {
          const result = yield* exercise(
            protocol,
            [{ chunks: [...protocol.metadata, ...protocol[content]], reset: true }, { chunks: protocol.success }],
            { source: "auto_mode" },
          )
          expectSuccess(result, 2)
          expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
          expect(
            result.events.some((event) => event.type === "reasoning-delta" || event.type === "tool-input-delta"),
          ).toBe(false)
        }),
      )
    }
  }

  for (const preamble of [false, true]) {
    it.effect(`Responses retries premature EOF before output with preamble=${preamble}`, () =>
      Effect.gen(function* () {
        const protocol = protocols[1]!
        const result = yield* exercise(protocol, [
          { chunks: preamble ? protocol.metadata : [] },
          { chunks: protocol.success },
        ])
        expectSuccess(result, 2)
        expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
      }),
    )
  }

  for (const content of ["text", "reasoning", "toolStart", "tool"] as const) {
    it.effect(`Responses does not replay ${content} after premature EOF`, () =>
      Effect.gen(function* () {
        const protocol = protocols[1]!
        const result = yield* exercise(protocol, [
          { chunks: [...protocol.metadata, ...protocol[content]] },
          { chunks: protocol.success },
        ])
        expect(Exit.isSuccess(result.exit)).toBe(true)
        expect(result.requests).toHaveLength(1)
        expect(result.notices).toHaveLength(0)
        expect(result.events.filter(LLMEvent.is.providerError)).toEqual([
          {
            type: "provider-error",
            message: "OpenAI Responses stream ended before a completion event was received.",
            retryable: true,
          },
        ])
        expect(result.events.filter(LLMEvent.is.finish)).toHaveLength(0)
      }),
    )
  }

  it.effect("Responses premature EOF exhausts the existing retry budget", () =>
    Effect.gen(function* () {
      const result = yield* exercise(protocols[1]!, [{ chunks: [] }, { chunks: [] }, { chunks: [] }])
      expect(result.requests).toHaveLength(3)
      expect(result.notices.map((notice) => notice.attempt)).toEqual([1, 2])
      expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
      expect(result.events.filter(LLMEvent.is.finish)).toHaveLength(0)
    }),
  )

  for (const status of ["completed", "incomplete"] as const) {
    it.effect(`Responses ${status} is terminal rather than premature EOF`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocols[1]!, [{
          chunks: [{
            type: `response.${status}`,
            response: {
              id: "response_terminal",
              status,
              ...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
            },
          }],
        }])
        expect(result.requests).toHaveLength(1)
        expect(result.notices).toHaveLength(0)
        expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(0)
        expect(result.events.filter(LLMEvent.is.finish)).toHaveLength(1)
        expect(result.events.find(LLMEvent.is.finish)?.reason).toBe(status === "completed" ? "stop" : "length")
      }),
    )
  }

  for (const { boundary, source } of (["reading", "backoff"] as const).flatMap((boundary) =>
    ([undefined, "auto_mode"] as const).map((source) => ({ boundary, source })),
  )) {
    it.effect(`Responses ${source ?? "ordinary"} cancellation during ${boundary} does not retry premature EOF`, () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const observed = { requests: 0, retries: 0 }
        const fiber = yield* LLMClient.stream(
          LLM.request({ model: protocols[1]!.model, prompt: "Say hello.", querySource: source }),
          {
            onRetry: () =>
              Effect.sync(() => {
                observed.retries++
              }).pipe(Effect.andThen(Deferred.succeed(reached, undefined)), Effect.asVoid),
          },
        ).pipe(
          Stream.runCollect,
          Effect.provide(
            dynamicResponse((input) =>
              Effect.gen(function* () {
                observed.requests++
                if (boundary === "reading") yield* Deferred.succeed(reached, undefined)
                return input.respond(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      if (source === "auto_mode") {
                        for (const event of protocols[1]!.tool) {
                          controller.enqueue(new TextEncoder().encode(sseRaw(`data: ${JSON.stringify(event)}`)))
                        }
                      }
                      if (boundary === "backoff") controller.close()
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                )
              }),
            ),
          ),
          Effect.provideService(RequestExecutor.RetryLimit, 2),
          Effect.forkChild,
        )
        const outcome = yield* Effect.raceFirst(
          Deferred.await(reached).pipe(Effect.as("reached" as const)),
          Fiber.await(fiber).pipe(Effect.as("finished" as const)),
        )
        expect(outcome).toBe("reached")
        yield* Fiber.interrupt(fiber)
        yield* TestClock.adjust(120_000)
        expect(observed.requests).toBe(1)
        expect(observed.retries).toBe(boundary === "backoff" ? 1 : 0)
      }),
    )
  }

  for (const protocol of protocols) {
    it.effect(`${protocol.name} ignores SSE reconnection hints without truncating the current response`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocol, [{
          rawChunks: [
            "retry: 1000\n\n",
            ...protocol.success.flatMap((chunk) => [
              sseRaw(`data: ${JSON.stringify(chunk)}`),
              "retry: 2000\n\n",
            ]),
          ],
        }])
        expectSuccess(result, 1)
        expect(result.notices).toHaveLength(0)
      }),
    )

    for (const metadata of [false, true]) {
      it.effect(`${protocol.name} retries overload before output with metadata=${metadata}`, () =>
        Effect.gen(function* () {
          const result = yield* exercise(protocol, [
            { chunks: [...(metadata ? protocol.metadata : []), protocol.error()] },
            { chunks: protocol.success },
          ])
          expectSuccess(result, 2)
          expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
          expect(result.notices[0]?.error.retryable).toBe(true)
        }),
      )
    }

    for (const metadata of [false, true]) {
      it.effect(`${protocol.name} retries a connection reset before output with metadata=${metadata}`, () =>
        Effect.gen(function* () {
          const result = yield* exercise(protocol, [
            { chunks: metadata ? protocol.metadata : [], reset: true },
            { chunks: protocol.success },
          ])
          expectSuccess(result, 2)
          expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
        }),
      )
    }

    for (const content of ["text", "reasoning", "tool"] as const) {
      for (const failure of ["overload", "reset"] as const) {
        it.effect(`${protocol.name} does not replay ${content} after ${failure}`, () =>
          Effect.gen(function* () {
            const result = yield* exercise(protocol, [
              {
                chunks: [
                  ...protocol.metadata,
                  ...protocol[content],
                  ...(failure === "overload" ? [protocol.error()] : []),
                ],
                reset: failure === "reset",
              },
              { chunks: protocol.success },
            ])
            expect(result.requests).toHaveLength(1)
            expect(result.notices).toHaveLength(0)
            expect(result.events.filter(LLMEvent.is.stepStart)).toHaveLength(1)
            expect(
              result.events.some(
                (event) =>
                  event.type ===
                  (content === "text"
                    ? "text-delta"
                    : content === "reasoning"
                      ? "reasoning-delta"
                      : "tool-input-delta"),
              ),
            ).toBe(true)
            expect(
              result.events
                .filter(LLMEvent.is.textDelta)
                .map((event) => event.text)
                .join(""),
            ).not.toContain("Hello")
            if (failure === "overload") expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
            if (failure === "reset") expect(Exit.isFailure(result.exit)).toBe(true)
          }),
        )
      }
    }

    it.effect(`${protocol.name} preserves one original provider error when the retry budget is exhausted`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(
          protocol,
          Array.from({ length: 3 }, () => ({ chunks: [...protocol.metadata, protocol.error()] })),
        )
        expect(Exit.isSuccess(result.exit)).toBe(true)
        expect(result.requests).toHaveLength(3)
        expect(result.notices.map((notice) => notice.attempt)).toEqual([1, 2])
        expect(result.notices.map((notice) => notice.maxRetries)).toEqual([2, 2])
        expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
        expect(result.events).toHaveLength(1)
        expect(result.events.find(LLMEvent.is.providerError)?.message).toContain(
          "Our servers are currently overloaded. Please try again later.",
        )
        expect(result.events.some(LLMEvent.is.textDelta)).toBe(false)
      }),
    )

    it.effect(`${protocol.name} does not replay a tool start before its arguments arrive`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocol, [
          { chunks: [...protocol.toolStart, protocol.error()] },
          { chunks: protocol.success },
        ])
        expect(result.requests).toHaveLength(1)
        expect(result.notices).toHaveLength(0)
        expect(result.events.filter(LLMEvent.is.toolInputStart)).toHaveLength(1)
        expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
      }),
    )

    it.effect(`${protocol.name} rejects malformed stream data without retrying`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocol, [{ raw: "data: {not-valid-json}\n\n" }, { chunks: protocol.success }])
        expect(result.requests).toHaveLength(1)
        expect(result.notices).toHaveLength(0)
        expect(Exit.isFailure(result.exit)).toBe(true)
      }),
    )

    for (const code of [
      "invalid_request_error",
      "insufficient_quota",
      "context_length_exceeded",
      "authentication_error",
    ]) {
      it.effect(`${protocol.name} does not retry ${code}`, () =>
        Effect.gen(function* () {
          const result = yield* exercise(protocol, [
            { chunks: [protocol.error(code, `${code}: cannot process this request`)] },
            { chunks: protocol.success },
          ])
          expect(result.requests).toHaveLength(1)
          expect(result.notices).toHaveLength(0)
          expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
          expect(result.events.find(LLMEvent.is.providerError)?.message).toContain(code)
        }),
      )
    }

    it.effect(`${protocol.name} cancels an open failed response before retrying`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocol, [
          { chunks: [...protocol.metadata, protocol.error()], open: true },
          { chunks: protocol.success },
        ])
        expectSuccess(result, 2)
        expect(result.canceled).toContain(0)
        expect(result.lifecycle.indexOf("cancel:0")).toBeLessThan(result.lifecycle.indexOf("request:1"))
      }),
    )
  }

  for (const order of ["http-first", "sse-first"] as const) {
    it.effect(`HTTP 503 and SSE failures consume the same budget in ${order} order`, () =>
      Effect.gen(function* () {
        const protocol = protocols[0]!
        const http = { status: 503, body: "upstream HTTP 503" }
        const sse = { chunks: [protocol.error()] }
        const result = yield* exercise(protocol, order === "http-first" ? [http, sse, http] : [sse, http, sse])
        expect(result.requests).toHaveLength(3)
        expect(result.notices.map((notice) => notice.attempt)).toEqual([1, 2])
        expect(result.notices.map((notice) => notice.maxRetries)).toEqual([2, 2])
        if (order === "sse-first") {
          expect(Exit.isSuccess(result.exit)).toBe(true)
          expect(result.events.filter(LLMEvent.is.providerError)).toHaveLength(1)
          expect(result.events.find(LLMEvent.is.providerError)?.message).toContain(
            "Our servers are currently overloaded",
          )
        }
        if (order === "http-first") {
          expect(Exit.isFailure(result.exit)).toBe(true)
          if (Exit.isFailure(result.exit)) expect(String(result.exit.cause)).toContain("upstream HTTP 503")
        }
      }),
    )
  }

  it.effect("exhausted connection resets preserve the typed transport error", () =>
    Effect.gen(function* () {
      const result = yield* exercise(protocols[0]!, [{ reset: true }, { reset: true }], { limit: 1 })
      expect(result.requests).toHaveLength(2)
      expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
      expect(Exit.isFailure(result.exit)).toBe(true)
      if (Exit.isFailure(result.exit)) {
        const error = result.exit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(error && "error" in error ? error.error : undefined).toBeInstanceOf(LLMError)
        expect(String(result.exit.cause)).toContain("connection reset by peer")
      }
    }),
  )

  it.effect("reset diagnostics preserve the cause while redacting actual request credentials", () =>
    Effect.gen(function* () {
      const secret = "retry-private-token-ABC-4321"
      const protocol = {
        ...protocols[0]!,
        model: OpenAIChat.route
          .with({ auth: Auth.bearer(secret), endpoint: { baseURL: "https://retry.test/v1" } })
          .model({ id: "retry-model" }),
      }
      const reset: ResponseStep = {
        reset: true,
        resetMessage: (authorization) => {
          expect(authorization).toBe(`Bearer ${secret}`)
          return `connection reset by peer; received ${authorization}; token=diagnostic-other-secret; ${"x".repeat(2000)}`
        },
      }
      const result = yield* exercise(protocol, [reset, reset], { limit: 1 })
      expect(result.requests).toHaveLength(2)
      expect(result.notices).toHaveLength(1)
      expect(Exit.isFailure(result.exit)).toBe(true)
      const diagnostics = JSON.stringify({ exit: result.exit, retries: result.notices })
      expect(diagnostics).toContain("connection reset by peer")
      expect(diagnostics).toContain("<redacted>")
      expect(diagnostics).not.toContain(secret)
      expect(diagnostics).not.toContain("diagnostic-other-secret")
      expect(result.notices[0]?.error.message.length).toBeLessThan(700)
    }),
  )

  for (const status of [401, 400, 413]) {
    it.effect(`HTTP ${status} does not consume a retry`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocols[0]!, [{ status }, { chunks: protocols[0]!.success }])
        expect(result.requests).toHaveLength(1)
        expect(result.notices).toHaveLength(0)
        expect(Exit.isFailure(result.exit)).toBe(true)
      }),
    )
  }

  for (const source of ["agent:builtin:general", "agent:custom", "generate_session_title"] as const) {
    it.effect(`HTTP 529 honors the execution role of ${source}`, () =>
      Effect.gen(function* () {
        const result = yield* exercise(protocols[0]!, [{ status: 529 }, { chunks: protocols[0]!.success }], { source })
        if (source === "generate_session_title") {
          expect(result.requests).toHaveLength(1)
          expect(result.notices).toHaveLength(0)
          expect(Exit.isFailure(result.exit)).toBe(true)
          return
        }
        expectSuccess(result, 2)
        expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
      }),
    )
  }

  it.effect("Responses also retries a top-level SSE error event", () =>
    Effect.gen(function* () {
      const protocol = protocols[1]!
      const result = yield* exercise(protocol, [
        {
          chunks: [
            ...protocol.metadata,
            {
              type: "error",
              code: "server_error",
              message: "Our servers are currently overloaded. Please try again later.",
            },
          ],
        },
        { chunks: protocol.success },
      ])
      expectSuccess(result, 2)
      expect(result.notices.map((notice) => notice.attempt)).toEqual([1])
    }),
  )

  it.effect("interrupting semantic retry backoff releases the response and sends no new request", () =>
    Effect.gen(function* () {
      const retrying = yield* Deferred.make<void>()
      const observed = { requests: 0, canceled: false, notices: [] as RetryNotice[] }
      const fiber = yield* LLMClient.stream(LLM.request({ model: protocols[0]!.model, prompt: "Say hello." }), {
        onRetry: (notice) =>
          Effect.sync(() => {
            observed.notices.push(notice)
          }).pipe(Effect.andThen(Deferred.succeed(retrying, undefined)), Effect.asVoid),
      }).pipe(
        Stream.runCollect,
        Effect.provide(
          dynamicResponse((input) =>
            Effect.sync(() => {
              observed.requests++
              return input.respond(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode(sseRaw(`data: ${JSON.stringify(protocols[0]!.error())}`)),
                    )
                  },
                  cancel() {
                    observed.canceled = true
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              )
            }),
          ),
        ),
        Effect.provideService(RequestExecutor.RetryLimit, 2),
        Effect.forkChild,
      )
      const boundary = yield* Effect.raceFirst(
        Deferred.await(retrying).pipe(Effect.as("retrying" as const)),
        Fiber.await(fiber).pipe(Effect.as("finished" as const)),
      )
      expect(boundary).toBe("retrying")
      expect(observed.canceled).toBe(true)
      yield* Fiber.interrupt(fiber)
      yield* TestClock.adjust(120_000)
      expect(observed.requests).toBe(1)
      expect(observed.notices.map((notice) => notice.attempt)).toEqual([1])
    }),
  )
})
