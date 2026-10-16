import { afterEach, beforeEach, expect } from "bun:test"
import { Cause, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { tool } from "ai"
import z from "zod"
import path from "node:path"
import { LLMRequest, Message } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols"
import { Auth, LLMClient, RequestAdmission } from "@stodex-ai/llm/route"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { RequestCapacity } from "@stodex-ai/core/llm/request-capacity"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"
import { MessageID, SessionID } from "../../src/session/schema"
import { EffectBridge } from "../../src/effect/bridge"
import { testEffect, pollWithTimeout } from "../lib/effect"
import { tmpdir } from "../fixture/fixture"

type Call = {
  model: string
  authorization: string | null
  attempt: number
  active: boolean
  controller: ReadableStreamDefaultController<Uint8Array>
}

let fixture: Awaited<ReturnType<typeof setup>>

beforeEach(async () => {
  fixture = await setup()
})
afterEach(async () => {
  await fixture.server.stop(true)
  fixture.manager.close()
  await fixture.directory[Symbol.asyncDispose]()
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node, LayerNodePlatform.llmClient]), [
    [
      RequestCapacity.node,
      Layer.effect(
        RequestAdmission.Service,
        Effect.sync(() => ({
          acquire: (input: Parameters<RequestAdmission.Interface["acquire"]>[0]) =>
            fixture.manager.service.acquire(input).pipe(
              Effect.map((permit) => ({
                ...permit,
                finish: (outcome: RequestAdmission.Outcome) =>
                  permit.finish(outcome).pipe(Effect.tap(() => Effect.sync(() => fixture.hooks.finish?.(outcome)))),
              })),
            ),
        })),
      ),
    ],
  ]),
)

it.instance(
  "legacy Static provider yields its real HTTP stream to V2 and executes only the completed tool",
  () =>
    Effect.gen(function* () {
      const executed: string[] = []
      const bridge = yield* EffectBridge.make()
      const background = yield* legacy("static", {
        priority: "background",
        tools: {
          edit: tool({
            inputSchema: z.object({}),
            execute: async (_args, options) => {
              executed.push(options.toolCallId)
              return (await bridge.promise(native("tool-dependency"))).text
            },
          }),
        },
      }).pipe(Effect.forkScoped)
      yield* received("static", 1)
      const foreground = yield* native("foreground").pipe(Effect.forkScoped)
      yield* received("foreground", 1)
      expect(fixture.calls[0].active).toBe(false)
      expect(fixture.peak).toBe(1)
      expect(executed).toEqual([])
      expect(fixture.order.slice(0, 3)).toEqual(["start:static:1", "close:static:1", "start:foreground:1"])
      fixture.finish("foreground")
      expect((yield* Fiber.join(foreground)).text).toContain("foreground:1")
      yield* received("static", 2)
      fixture.finish("static", true)
      yield* received("tool-dependency", 1)
      fixture.finish("tool-dependency")
      const events = yield* Fiber.join(background)
      expect(executed).toEqual(["edit-static-2"])
      expect(events.filter((event) => event.type === "tool-call").map((event) => event.id)).toEqual(["edit-static-2"])
      expect(JSON.stringify(events)).not.toContain("discard-static-1")
      expect(fixture.peak).toBe(1)
      expect(fixture.calls.every((call) => call.authorization === "Bearer shared-key")).toBe(true)
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

it.instance(
  "legacy and V2 foreground requests share one actual credential pool without preempting foreground",
  () =>
    Effect.gen(function* () {
      const first = yield* legacy("first", { priority: "foreground" }).pipe(Effect.forkScoped)
      yield* received("first", 1)
      const second = yield* native("second").pipe(Effect.forkScoped)
      yield* pollWithTimeout(
        Effect.sync(() =>
          fixture.manager.snapshot(target()).tickets.filter((ticket) => ticket.status === 0).length === 1
            ? true
            : undefined,
        ),
        "V2 request never entered the shared credential queue",
      )
      expect(fixture.calls.map((call) => call.model)).toEqual(["first"])
      expect(fixture.calls[0].active).toBe(true)
      fixture.finish("first")
      yield* Fiber.join(first)
      yield* received("second", 1)
      fixture.finish("second")
      yield* Fiber.join(second)
      expect(fixture.peak).toBe(1)
      expect(fixture.order).not.toContain("close:first:1")
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

for (const scenario of ["different-key", "spare-capacity"] as const) {
  const max = scenario === "spare-capacity" ? 2 : 1
  it.instance(
    `legacy background is not preempted for ${scenario}`,
    () =>
      Effect.gen(function* () {
        const background = yield* legacy("static", { priority: "background" }).pipe(Effect.forkScoped)
        yield* received("static", 1)
        const foreground = yield* native(
          "foreground",
          max,
          scenario === "different-key" ? "other-key" : "shared-key",
        ).pipe(Effect.forkScoped)
        yield* received("foreground", 1)
        expect(fixture.calls[0].active).toBe(true)
        expect(fixture.peak).toBe(2)
        fixture.finish("foreground")
        yield* Fiber.join(foreground)
        fixture.finish("static")
        yield* Fiber.join(background)
        expect(fixture.calls.filter((call) => call.model === "static")).toHaveLength(1)
        expect(fixture.order.some((entry) => entry.startsWith("close:"))).toBe(false)
        expect(fixture.manager.snapshot(target(max)).tickets).toHaveLength(0)
      }),
    { config: () => config(max) },
    20_000,
  )
}

it.instance(
  "user abort closes active legacy background without replay or tool execution",
  () =>
    Effect.gen(function* () {
      const abort = new AbortController()
      const executed: string[] = []
      const request = yield* legacy("static", {
        priority: "background",
        abort: abort.signal,
        tools: {
          edit: tool({
            inputSchema: z.object({}),
            execute: async () => {
              executed.push("edit")
              return "done"
            },
          }),
        },
      }).pipe(Effect.exit, Effect.forkScoped)
      yield* received("static", 1)
      abort.abort(new Error("User stopped the workflow"))
      yield* Fiber.join(request)
      yield* pollWithTimeout(
        Effect.sync(() => (!fixture.calls[0].active ? true : undefined)),
        "aborted HTTP stream remained open",
      )
      expect(executed).toEqual([])
      expect(fixture.calls).toHaveLength(1)
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

it.instance(
  "user abort during completed request release prevents buffered tools from being published",
  () =>
    Effect.gen(function* () {
      const abort = new AbortController()
      const executed: string[] = []
      fixture.hooks.finish = (outcome) => {
        if (outcome.type === "success") abort.abort(new Error("User stopped during request release"))
      }
      const request = yield* legacy("static", {
        priority: "background",
        abort: abort.signal,
        tools: {
          edit: tool({
            inputSchema: z.object({}),
            execute: async () => {
              executed.push("edit")
              return "done"
            },
          }),
        },
      }).pipe(Effect.exit, Effect.forkScoped)
      yield* received("static", 1)
      fixture.finish("static", true)
      yield* Fiber.join(request)
      expect(abort.signal.aborted).toBe(true)
      expect(executed).toEqual([])
      expect(fixture.calls).toHaveLength(1)
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

it.instance(
  "aborting a queued legacy request removes its ticket and never reaches HTTP",
  () =>
    Effect.gen(function* () {
      const active = yield* native("foreground").pipe(Effect.forkScoped)
      yield* received("foreground", 1)
      const abort = new AbortController()
      const queued = yield* legacy("static", { priority: "background", abort: abort.signal }).pipe(
        Effect.exit,
        Effect.forkScoped,
      )
      yield* pollWithTimeout(
        Effect.sync(() =>
          fixture.manager.snapshot(target()).tickets.some((ticket) => ticket.status === 0) ? true : undefined,
        ),
        "legacy request never entered the shared credential queue",
      )
      abort.abort(new Error("User cancelled queued work"))
      yield* Fiber.join(queued)
      expect(fixture.calls.map((call) => call.model)).toEqual(["foreground"])
      expect(fixture.manager.snapshot(target()).tickets.filter((ticket) => ticket.status === 0)).toHaveLength(0)
      fixture.finish("foreground")
      yield* Fiber.join(active)
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

it.instance(
  "user abort while a yielded legacy request is requeued prevents its replay",
  () =>
    Effect.gen(function* () {
      const abort = new AbortController()
      const background = yield* legacy("static", { priority: "background", abort: abort.signal }).pipe(
        Effect.exit,
        Effect.forkScoped,
      )
      yield* received("static", 1)
      const foreground = yield* native("foreground").pipe(Effect.forkScoped)
      yield* received("foreground", 1)
      expect(fixture.calls[0].active).toBe(false)
      yield* pollWithTimeout(
        Effect.sync(() =>
          fixture.manager.snapshot(target()).tickets.some((ticket) => ticket.status === 0) ? true : undefined,
        ),
        "yielded background did not requeue",
      )
      abort.abort(new Error("Stop the yielded workflow"))
      yield* Fiber.join(background)
      expect(fixture.manager.snapshot(target()).tickets.filter((ticket) => ticket.status === 0)).toHaveLength(0)
      fixture.finish("foreground")
      yield* Fiber.join(foreground)
      expect(fixture.calls.map((call) => call.model)).toEqual(["static", "foreground"])
      expect(fixture.manager.snapshot(target()).tickets).toHaveLength(0)
    }),
  { config: () => config(1) },
  20_000,
)

for (const scenario of ["concurrency", "rate"] as const) {
  it.instance(
    `legacy ${scenario} pressure updates the shared pool with the correct limit policy`,
    () =>
      Effect.gen(function* () {
        fixture.failures.set("first", scenario)
        const started = Date.now()
        yield* legacy("first", { priority: "foreground" }).pipe(Effect.exit)
        const snapshot = fixture.manager.snapshot(target(4))
        expect(snapshot.effective).toBe(scenario === "concurrency" ? 1 : 4)
        expect(snapshot.cooldown).toBeGreaterThan(started)
        expect(snapshot.failures).toBe(scenario === "concurrency" ? 1 : 0)
        expect(snapshot.tickets).toHaveLength(0)
      }),
    { config: () => config(4) },
    20_000,
  )
}

it.instance(
  "OpenAI Responses failed events retain nested concurrency codes in the shared pool",
  () =>
    Effect.gen(function* () {
      fixture.failures.set("first", "responses-concurrency")
      yield* legacy("first", { priority: "foreground", provider: "admission-responses" }).pipe(Effect.exit)
      const snapshot = fixture.manager.snapshot(target(4))
      expect(snapshot.effective).toBe(1)
      expect(snapshot.failures).toBe(1)
      expect(snapshot.tickets).toHaveLength(0)
      expect(fixture.paths).toEqual(["/v1/responses"])
    }),
  { config: () => config(4) },
  20_000,
)

function legacy(
  model: string,
  options: {
    priority: "foreground" | "background"
    tools?: LLM.StreamInput["tools"]
    abort?: AbortSignal
    provider?: string
  },
) {
  return Effect.gen(function* () {
    const provider = yield* Provider.Service
    const llm = yield* LLM.Service
    const resolved = yield* provider.getModel(
      ProviderV2.ID.make(options.provider ?? "admission"),
      ModelV2.ID.make(model),
    )
    const sessionID = SessionID.make(`session-${model}`)
    return yield* llm
      .stream({
        sessionID,
        user: {
          id: MessageID.make(`msg-${model}`),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: "worker",
          model: { providerID: resolved.providerID, modelID: resolved.id },
        },
        model: resolved,
        agent: { name: "worker", mode: "subagent", options: {}, permission: [] },
        system: ["Run the requested task."],
        messages: [{ role: "user", content: "Execute" }],
        tools: options.tools ?? {},
        abort: options.abort,
      })
      .pipe(Stream.provideService(RequestAdmission.Priority, options.priority), Stream.runCollect)
  }).pipe(Effect.tapCause((cause) => Effect.sync(() => fixture.errors.push(...Cause.prettyErrors(cause).map(String)))))
}

function native(model: string, max = 1, key = "shared-key") {
  return LLMClient.generate(
    new LLMRequest({
      model: OpenAIChat.route
        .with({
          provider: "v2-alias",
          endpoint: { baseURL: `${fixture.server.url.origin}/v1` },
          auth: Auth.bearer(Auth.value(key)),
          http: { concurrency: { max } },
        })
        .model({ id: model }),
      querySource: "repl_main_thread",
      system: [],
      messages: [Message.user("Execute")],
      tools: [],
    }),
  )
}

function target(max = 1) {
  return {
    url: `${fixture.server.url.origin}/v1/chat/completions`,
    headers: { authorization: "Bearer shared-key" },
    policy: { max },
  }
}

function received(model: string, attempt: number) {
  return pollWithTimeout(
    Effect.sync(() => {
      if (fixture.errors.length) throw new Error(fixture.errors.join("\n"))
      return fixture.calls.find((call) => call.model === model && call.attempt === attempt)
    }),
    `${model} HTTP attempt ${attempt} never started`,
    "8 seconds",
  )
}

function config(max: number) {
  return {
    enabled_providers: ["admission", "admission-responses"],
    provider: {
      admission: {
        name: "Admission fixture",
        npm: "@ai-sdk/openai-compatible",
        options: { apiKey: "shared-key", baseURL: `${fixture.server.url.origin}/v1`, concurrency: { max } },
        models: Object.fromEntries(
          ["static", "first"].map((id) => [
            id,
            {
              id,
              name: id,
              limit: { context: 200_000, output: 4096 },
              tool_call: true,
            },
          ]),
        ),
      },
      "admission-responses": {
        name: "Responses admission fixture",
        npm: "@ai-sdk/openai",
        options: { apiKey: "shared-key", baseURL: `${fixture.server.url.origin}/v1`, concurrency: { max } },
        models: { first: { id: "first", name: "first", limit: { context: 200_000, output: 4096 } } },
      },
    },
  }
}

async function setup() {
  const directory = await tmpdir()
  const manager = RequestCapacity.make(path.join(directory.path, "capacity.sqlite"))
  const hooks: { finish?: (outcome: RequestAdmission.Outcome) => void } = {}
  const calls: Call[] = []
  const errors: string[] = []
  const failures = new Map<string, "concurrency" | "rate" | "responses-concurrency">()
  const paths: string[] = []
  const order: string[] = []
  const counts = { active: 0, peak: 0 }
  const encode = (call: Pick<Call, "model" | "attempt">, delta: object, finish: string | null = null) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({
        id: `${call.model}-${call.attempt}`,
        object: "chat.completion.chunk",
        created: 0,
        model: call.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = Schema.decodeUnknownSync(
        Schema.Struct({
          model: Schema.String,
          tools: Schema.optional(Schema.Array(Schema.Struct({ function: Schema.Struct({ name: Schema.String }) }))),
        }),
      )(await request.json())
      const failure = failures.get(body.model)
      paths.push(new URL(request.url).pathname)
      if (failure === "rate")
        return Response.json(
          { error: { message: "Too many requests", code: "rate_limit_exceeded" } },
          {
            status: 429,
            headers: { "retry-after": "1" },
          },
        )
      const attempt = calls.filter((call) => call.model === body.model).length + 1
      const current = { model: body.model, attempt }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const call = { ...current, authorization: request.headers.get("authorization"), active: true, controller }
            calls.push(call)
            order.push(`start:${call.model}:${call.attempt}`)
            counts.peak = Math.max(counts.peak, ++counts.active)
            if (failure === "concurrency" || failure === "responses-concurrency") {
              const error = { message: "Busy", code: "gateway_concurrency_limit", type: "requests" }
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify(
                    failure === "responses-concurrency"
                      ? { type: "response.failed", sequence_number: 1, response: { error } }
                      : { error },
                  )}\n\n`,
                ),
              )
              call.active = false
              counts.active--
              controller.close()
              return
            }
            controller.enqueue(
              encode(call, {
                role: "assistant",
                content: call.model === "static" && attempt === 1 ? "discard-static-1" : `${call.model}:${attempt}`,
              }),
            )
            if (call.model === "static" && body.tools?.some((tool) => tool.function.name === "edit"))
              controller.enqueue(
                encode(call, {
                  tool_calls: [
                    {
                      index: 0,
                      id: `edit-static-${attempt}`,
                      type: "function",
                      function: { name: "edit", arguments: "{}" },
                    },
                  ],
                }),
              )
          },
          cancel() {
            const call = calls.find((call) => call.model === current.model && call.attempt === current.attempt)!
            if (!call.active) return
            call.active = false
            counts.active--
            order.push(`close:${call.model}:${call.attempt}`)
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return {
    directory,
    manager,
    hooks,
    server,
    calls,
    order,
    errors,
    failures,
    paths,
    get peak() {
      return counts.peak
    },
    finish(model: string, tools = false) {
      const call = calls.findLast((call) => call.model === model && call.active)
      if (!call) throw new Error(`No active request for ${model}`)
      call.controller.enqueue(encode(call, {}, tools ? "tool_calls" : "stop"))
      call.controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      call.active = false
      counts.active--
      order.push(`finish:${call.model}:${call.attempt}`)
      call.controller.close()
    },
  }
}
