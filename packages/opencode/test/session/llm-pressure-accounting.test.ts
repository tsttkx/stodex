import { afterAll, beforeAll, expect, spyOn } from "bun:test"
import { Effect, Exit, Fiber, Stream } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { LLMAISDK } from "@/session/llm/ai-sdk"
import { MessageID, SessionID } from "@/session/schema"
import { ModelCapacity } from "@/tool/model-capacity"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node, ModelCapacity.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: false })],
  ]),
)
const cases = [
  { name: "pressure followed by EOF", mode: "eof", pressure: true },
  { name: "pressure without EOF", mode: "held", pressure: true },
  { name: "duplicate pressure followed by finish and EOF", mode: "duplicate-finish", pressure: true },
  { name: "pressure followed by a broken HTTP body", mode: "read-failure", pressure: true },
  { name: "ordinary error followed by EOF", mode: "eof", pressure: false },
  { name: "ordinary error without EOF", mode: "held", pressure: false },
  { name: "successful completion", mode: "success", pressure: false },
  { name: "explicit abort before an error", mode: "abort", pressure: false },
] as const
const wire = {
  server: undefined as ReturnType<typeof Bun.serve> | undefined,
  body: undefined as ReadableStreamDefaultController<Uint8Array> | undefined,
  closed: false,
  current: cases[0] as (typeof cases)[number],
  requested: Promise.withResolvers<void>(),
  requests: 0,
  bodyFailures: 0,
}

function release() {
  if (wire.closed || !wire.body) return
  wire.closed = true
  wire.body.close()
}

function brokenBody() {
  if (wire.closed || !wire.body) return
  wire.closed = true
  wire.bodyFailures++
  wire.body.error(new Error("owned HTTP body failed after its error frame"))
}

beforeAll(() => {
  wire.server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe("/v1/chat/completions")
      const body: unknown = await request.json()
      expect(body).toMatchObject({ stream: true, model: "qwen-plus" })
      wire.requests++
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            wire.body = controller
            const frame = (value: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`))
            const finish = () => {
              frame({ id: "owned-completion", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
              release()
            }
            wire.requested.resolve()
            if (wire.current.mode === "abort") {
              controller.enqueue(new TextEncoder().encode(": owned response open\n\n"))
              return
            }
            if (wire.current.mode === "success") {
              frame({
                id: "owned-completion",
                choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
              })
              finish()
              return
            }
            const error = {
              error: {
                message: wire.current.pressure ? "Too Many Requests: overloaded" : "Invalid input supplied",
                type: "server_error",
                code: wire.current.pressure ? "overloaded_error" : "invalid_request_error",
              },
            }
            frame(error)
            if (wire.current.mode === "duplicate-finish") {
              frame(error)
              finish()
            }
            if (wire.current.mode === "eof") release()
          },
          cancel() {
            wire.closed = true
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
})

afterAll(async () => {
  release()
  await wire.server?.stop(true)
})

for (const current of cases) {
  it.instance(
    `accounts for ${current.name} once through the actual provider and SQLite`,
    () =>
      Effect.gen(function* () {
        wire.current = current
        wire.closed = false
        wire.body = undefined
        wire.requests = 0
        wire.bodyFailures = 0
        wire.requested = Promise.withResolvers<void>()
        const llm = yield* LLM.Service
        const provider = yield* Provider.Service
        const capacity = yield* ModelCapacity.Service
        const model = yield* provider.getModel(ProviderV2.ID.make("alibaba"), ModelV2.ID.make("qwen-plus"))
        const language = yield* provider.getLanguage(model)
        const controller = new AbortController()
        const errorDelivered = Promise.withResolvers<unknown>()
        const errors: unknown[] = []
        const order: string[] = []
        const signals: AbortSignal[] = []
        const providerAbort = () => order.push("provider-abort")
        const doStream = language.doStream.bind(language)
        const pressure = capacity.pressure
        const releaseLease = capacity.release
        const adapt = LLMAISDK.toLLMEvents
        yield* Effect.acquireRelease(
          Effect.sync(() => [
            spyOn(language, "doStream").mockImplementation((options) => {
              if (options.abortSignal) {
                signals.push(options.abortSignal)
                options.abortSignal.addEventListener("abort", providerAbort, { once: true })
              }
              return doStream(options)
            }),
            spyOn(capacity, "pressure").mockImplementation((lease, retryAt) =>
              Effect.suspend(() => {
                order.push("pressure")
                return pressure(lease, retryAt)
              }),
            ),
            spyOn(capacity, "release").mockImplementation((lease, outcome) =>
              Effect.suspend(() => {
                order.push(`release-${outcome}`)
                return releaseLease(lease, outcome)
              }),
            ),
            spyOn(LLMAISDK, "toLLMEvents").mockImplementation((state, event) => {
              if (event.type === "error") {
                errors.push(event.error)
                errorDelivered.resolve(event.error)
                if (current.mode === "read-failure") brokenBody()
              }
              return adapt(state, event)
            }),
          ]),
          (spies) =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore()
              for (const signal of signals) signal.removeEventListener("abort", providerAbort)
            }),
        )
        const sessionID = SessionID.make(`ses_pressure_${cases.indexOf(current)}`)
        const key = `pressure-accounting-${cases.indexOf(current)}`
        const fiber = yield* llm
          .stream({
            sessionID,
            user: {
              id: MessageID.make(`msg_pressure_${cases.indexOf(current)}`),
              sessionID,
              role: "user",
              time: { created: Date.now() },
              agent: "test",
              model: { providerID: model.providerID, modelID: model.id },
            },
            model: { ...model, options: { ...model.options, coordinatorConcurrency: 4, coordinatorCapacityKey: key } },
            agent: { name: "test", mode: "primary", options: {}, permission: [] },
            system: [],
            messages: [{ role: "user", content: "owned HTTP pressure regression" }],
            tools: {},
            retries: 0,
            abort: controller.signal,
          })
          .pipe(Stream.runDrain, Effect.forkScoped)
        yield* Effect.gen(function* () {
          yield* awaitWithTimeout(
            Effect.promise(() => wire.requested.promise),
            "actual provider did not reach owned HTTP",
            "5 seconds",
          )
          if (current.mode === "abort") controller.abort()
          if (current.mode !== "success" && current.mode !== "abort") {
            const error = yield* awaitWithTimeout(
              Effect.promise(() => errorDelivered.promise),
              "actual error did not reach host adapter",
              "5 seconds",
            )
            expect(error).toBe(current.pressure ? "Too Many Requests: overloaded" : "Invalid input supplied")
          }
          const result = yield* awaitWithTimeout(
            Fiber.await(fiber),
            "stream did not exit before owned EOF cleanup",
            "5 seconds",
          )
          if (current.mode === "abort") expect(controller.signal.aborted).toBe(true)
          if (current.mode !== "abort") expect(Exit.isSuccess(result)).toBe(current.mode === "success")
          if (current.mode === "success" || current.mode === "abort") expect(errors).toEqual([])
          const snapshot = yield* capacity.snapshot({
            provider_id: model.providerID,
            model_id: model.id,
            capacity_key: key,
          })
          expect(snapshot).toMatchObject({
            inflight: 0,
            configured_limit: 4,
            effective_limit: current.pressure ? 2 : 4,
            failure_streak: current.pressure ? 1 : 0,
            success_streak: current.mode === "success" ? 1 : 0,
          })
          expect(snapshot.cooldown_until > 0).toBe(current.pressure)
          expect(order.filter((step) => step === "pressure")).toHaveLength(current.pressure ? 1 : 0)
          expect(order.filter((step) => step.startsWith("release-"))).toEqual([
            current.mode === "success" ? "release-success" : "release-failure",
          ])
          if (current.pressure) expect(order.indexOf("pressure")).toBeLessThan(order.indexOf("release-failure"))
          if (current.pressure && current.mode === "held") {
            expect(order).toContain("provider-abort")
            expect(order.indexOf("release-failure")).toBeLessThan(order.indexOf("provider-abort"))
          }
          expect(wire.requests).toBe(1)
          expect(wire.bodyFailures).toBe(current.mode === "read-failure" ? 1 : 0)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              release()
              controller.abort()
            }),
          ),
        )
      }),
    {
      config: () => ({
        enabled_providers: ["alibaba"],
        provider: { alibaba: { options: { apiKey: "owned-fixture-key", baseURL: `${wire.server!.url.origin}/v1` } } },
      }),
    },
    30_000,
  )
}
