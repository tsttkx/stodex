import { afterEach, beforeEach, expect, spyOn } from "bun:test"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { MockLanguageModelV3 } from "ai/test"
import path from "node:path"
import { Effect, Exit, Fiber, Layer, Stream } from "effect"
import { RequestAdmission } from "@stodex-ai/llm/route"
import { RequestCapacity } from "@stodex-ai/core/llm/request-capacity"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { MessageID, SessionID } from "@/session/schema"
import { ProviderAdmission } from "@/provider/request-admission"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { tmpdir } from "../fixture/fixture"

let manager: ReturnType<typeof RequestCapacity.make>
let directory: Awaited<ReturnType<typeof tmpdir>>
beforeEach(async () => {
  directory = await tmpdir()
  manager = RequestCapacity.make(path.join(directory.path, "capacity.sqlite"))
})
afterEach(async () => {
  manager?.close()
  await directory?.[Symbol.asyncDispose]()
})
const target = {
  url: "https://example.invalid/v1/chat/completions",
  headers: { authorization: "Bearer test-key" },
  policy: { max: 1 },
}

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: false })],
    [
      RequestCapacity.node,
      Layer.effect(
        RequestAdmission.Service,
        Effect.sync(() => manager.service),
      ),
    ],
  ]),
)
const options = {
  config: {
    enabled_providers: ["alibaba"],
    provider: { alibaba: { options: { apiKey: "test-key", baseURL: "https://example.invalid/v1" } } },
  },
}

const fixture = (name: string, doStream: LanguageModelV3["doStream"]) =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service
    const llm = yield* LLM.Service
    const transportCalls: number[] = []
    const outcomes: RequestAdmission.Outcome[] = []
    const language = new MockLanguageModelV3({
      doStream: async (params) => {
        await ProviderAdmission.beforeFetch(target.url, { headers: target.headers })
        transportCalls.push(transportCalls.length + 1)
        return doStream(params)
      },
    })
    yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(provider, "getLanguage").mockImplementation(() => Effect.succeed(language))),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    // Keep real SQLite acquisition and observe finalized outcomes without replacing admission.
    const acquire = manager.service.acquire
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(manager.service, "acquire").mockImplementation((request) =>
          acquire(request).pipe(
            Effect.map((permit) => ({
              ...permit,
              finish: (outcome: RequestAdmission.Outcome) =>
                Effect.sync(() => outcomes.push(outcome)).pipe(Effect.andThen(permit.finish(outcome))),
            })),
          ),
        ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    const model = yield* provider.getModel(ProviderV2.ID.make("alibaba"), ModelV2.ID.make("qwen-plus"))
    const sessionID = SessionID.make(`session-capacity-cleanup-${name}`)
    const input: LLM.StreamInput = {
      sessionID,
      user: {
        id: MessageID.make(`msg-capacity-cleanup-${name}`),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: "test",
        model: { providerID: model.providerID, modelID: model.id },
      },
      model: { ...model, options: { ...model.options, concurrency: { max: 1 } } },
      agent: { name: "test", mode: "primary", options: {}, permission: [] },
      system: [],
      messages: [{ role: "user", content: "hello" }],
      tools: {},
      retries: 0,
    }
    return {
      language,
      transportCalls,
      outcomes,
      run: (abort?: AbortSignal) => llm.stream({ ...input, abort }).pipe(Stream.runDrain),
      snapshot: Effect.sync(() => manager.snapshot(target)),
    }
  })

function completed() {
  return {
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "text" })
        controller.enqueue({ type: "text-delta", id: "text", delta: "done" })
        controller.enqueue({ type: "text-end", id: "text" })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
        })
        controller.close()
      },
    }),
  }
}

it.instance(
  "releases capacity when a provider returns an already locked stream",
  () =>
    Effect.gen(function* () {
      const stream = new ReadableStream<LanguageModelV3StreamPart>()
      const reader = stream.getReader()
      yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel()))
      const test = yield* fixture("locked-stream", async () => ({ stream }))
      const result = yield* test.run().pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "releases capacity when interrupted before the provider returns its stream",
  () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const response = Promise.withResolvers<Awaited<ReturnType<LanguageModelV3["doStream"]>>>()
      const test = yield* fixture("pending-response", async () => {
        entered.resolve()
        return response.promise
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => response.resolve({ stream: new ReadableStream({ start: (c) => c.close() }) })),
      )
      const fiber = yield* test.run().pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => entered.promise),
        "provider was never called",
      )
      expect((yield* test.snapshot).tickets.filter((ticket) => ticket.status === 1)).toHaveLength(1)
      yield* awaitWithTimeout(Fiber.interrupt(fiber), "interruption did not complete")
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "releases capacity when provider setup rejects",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture("setup-rejection", async () => {
        throw new Error("provider setup failed")
      })
      expect(Exit.isFailure(yield* test.run().pipe(Effect.exit))).toBe(true)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "releases capacity when reading the provider stream fails",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture("read-rejection", async () => ({
        stream: new ReadableStream({ pull: (controller) => controller.error(new Error("provider read failed")) }),
      }))
      expect(Exit.isFailure(yield* test.run().pipe(Effect.exit))).toBe(true)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "counts a completed provider turn once when both stream and scope close",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture("completed", async () => completed())
      expect(Exit.isSuccess(yield* test.run().pipe(Effect.exit))).toBe(true)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
      expect(test.outcomes.map((outcome) => outcome.type)).toEqual(["success"])
      expect(test.language.doStreamCalls).toHaveLength(1)
    }),
  options,
)

it.instance(
  "admits the next request before an interrupted provider finishes cleanup",
  () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const response = Promise.withResolvers<Awaited<ReturnType<LanguageModelV3["doStream"]>>>()
      let calls = 0
      const test = yield* fixture("next-request", async () => {
        calls++
        if (calls > 1) return completed()
        entered.resolve()
        return response.promise
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => response.resolve(completed())))
      const fiber = yield* test.run().pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => entered.promise),
        "provider was never called",
      )
      yield* Fiber.interrupt(fiber)
      expect(
        Exit.isSuccess(yield* awaitWithTimeout(test.run(), "next request remained blocked").pipe(Effect.exit)),
      ).toBe(true)
      expect(test.language.doStreamCalls).toHaveLength(2)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
      expect(test.outcomes.map((outcome) => outcome.type)).toEqual(["cancelled", "success"])
    }),
  options,
)

it.instance(
  "does not start a provider call for an already aborted request",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture("already-aborted", async () => completed())
      const abort = new AbortController()
      abort.abort()
      yield* test.run(abort.signal).pipe(Effect.exit)
      expect(test.language.doStreamCalls).toHaveLength(0)
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "releases capacity on abort while provider setup is still pending",
  () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const response = Promise.withResolvers<Awaited<ReturnType<LanguageModelV3["doStream"]>>>()
      const test = yield* fixture("abort-pending", async () => {
        entered.resolve()
        return response.promise
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => response.resolve(completed())))
      const abort = new AbortController()
      const fiber = yield* test.run(abort.signal).pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => entered.promise),
        "provider was never called",
      )
      abort.abort()
      yield* pollWithTimeout(
        test.snapshot.pipe(Effect.map((state) => (state.tickets.length === 0 ? state : undefined))),
        "aborted request retained its reservation",
        "1 second",
      )
      yield* awaitWithTimeout(Fiber.await(fiber), "aborted stream remained pending")
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "cancels a pending body read even when the provider ignores the abort signal",
  () =>
    Effect.gen(function* () {
      const reading = Promise.withResolvers<void>()
      const canceled = Promise.withResolvers<void>()
      const test = yield* fixture("abort-body", async () => ({
        stream: new ReadableStream<LanguageModelV3StreamPart>(
          {
            pull() {
              reading.resolve()
            },
            cancel() {
              canceled.resolve()
              return Promise.reject(new Error("provider cancellation failed"))
            },
          },
          { highWaterMark: 0 },
        ),
      }))
      const abort = new AbortController()
      const fiber = yield* test.run(abort.signal).pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => reading.promise),
        "provider body was never read",
      )
      abort.abort()
      yield* awaitWithTimeout(
        Effect.promise(() => canceled.promise),
        "provider body was not canceled",
      )
      yield* awaitWithTimeout(Fiber.await(fiber), "aborted stream remained pending")
      expect((yield* test.snapshot).tickets).toHaveLength(0)
    }),
  options,
)

it.instance(
  "disposes a late provider response without changing the next request's success",
  () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const canceled = Promise.withResolvers<void>()
      const response = Promise.withResolvers<Awaited<ReturnType<LanguageModelV3["doStream"]>>>()
      let calls = 0
      const test = yield* fixture("late-response", async () => {
        calls++
        if (calls > 1) return completed()
        entered.resolve()
        return response.promise
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => response.resolve(completed())))
      const fiber = yield* test.run().pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => entered.promise),
        "provider was never called",
      )
      yield* Fiber.interrupt(fiber)
      yield* awaitWithTimeout(test.run(), "next request remained blocked")
      response.resolve({ stream: new ReadableStream({ cancel: () => canceled.resolve() }) })
      yield* awaitWithTimeout(
        Effect.promise(() => canceled.promise),
        "late provider stream was not canceled",
      )
      expect((yield* test.snapshot).tickets).toHaveLength(0)
      expect(test.outcomes.map((outcome) => outcome.type)).toEqual(["cancelled", "success"])
      expect(test.language.doStreamCalls).toHaveLength(2)
    }),
  options,
)

it.instance(
  "aborting a waiting request preserves the active request's capacity",
  () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const response = Promise.withResolvers<Awaited<ReturnType<LanguageModelV3["doStream"]>>>()
      const test = yield* fixture("waiting-request", async () => {
        entered.resolve()
        return response.promise
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => response.resolve(completed())))
      const active = yield* test.run().pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(
        Effect.promise(() => entered.promise),
        "provider was never called",
      )
      const abort = new AbortController()
      const waiting = yield* test.run(abort.signal).pipe(Effect.exit, Effect.forkScoped)
      yield* pollWithTimeout(
        test.snapshot.pipe(
          Effect.map((state) => (state.tickets.some((ticket) => ticket.status === 0) ? true : undefined)),
        ),
        "second request never waited for capacity",
      )
      abort.abort()
      yield* awaitWithTimeout(Fiber.await(waiting), "waiting request did not abort")
      expect(test.transportCalls).toHaveLength(1)
      expect((yield* test.snapshot).tickets).toHaveLength(1)
      expect((yield* test.snapshot).tickets[0]?.status).toBe(1)
      response.resolve(completed())
      yield* awaitWithTimeout(Fiber.join(active), "active request did not complete")
      expect((yield* test.snapshot).tickets).toHaveLength(0)
      expect(test.outcomes.map((outcome) => outcome.type)).toEqual(["success"])
    }),
  options,
)
