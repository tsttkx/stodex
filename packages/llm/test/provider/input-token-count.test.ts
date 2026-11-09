import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Auth, LLM, LLMClient } from "../../src"
import { AnthropicMessages, OpenAIChat, OpenAIResponses } from "../../src/protocols"
import { RequestExecutor } from "../../src/route"

const layer = LLMClient.layer.pipe(Layer.provide(RequestExecutor.fetchLayer))

test.each(["anthropic", "openai"] as const)(
  "counts the compiled %s input on the configured endpoint without generating a turn",
  async (protocol) => {
    const calls: Request[] = []
    let payload: Record<string, unknown> = {}
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        calls.push(request)
        payload = (await request.json()) as Record<string, unknown>
        return Response.json({ input_tokens: 175785 })
      },
    })
    const route = protocol === "anthropic" ? AnthropicMessages.route : OpenAIResponses.route
    const model = route
      .with({ endpoint: { baseURL: `${server.url}custom/v1` }, auth: Auth.bearer("fixture") })
      .model({ id: "model-id" })
    const request = LLM.request({
      model,
      system: "System",
      prompt: "Actual user message",
      generation: { maxTokens: 8000, temperature: 0 },
      tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }],
      http: { query: { version: "test" }, headers: { "x-test-client": "stodex" } },
    })
    const count = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* LLMClient.Service
        return yield* client.countInputTokens!(request)
      }).pipe(Effect.provide(layer)),
    )
    expect(count).toBe(175785)
    expect(calls).toHaveLength(1)
    const sent = calls[0]!
    expect(sent.method).toBe("POST")
    expect(sent.url).toBe(
      `${server.url}custom/v1/${protocol === "anthropic" ? "messages/count_tokens" : "responses/input_tokens"}?version=test`,
    )
    expect(sent.headers.get("authorization")).toBe("Bearer fixture")
    expect(sent.headers.get("x-test-client")).toBe("stodex")
    expect(payload.model).toBe("model-id")
    expect(JSON.stringify(payload)).toContain("Actual user message")
    expect(JSON.stringify(payload)).toContain("System")
    expect(payload.tools).toHaveLength(1)
    for (const key of ["stream", "max_tokens", "max_output_tokens", "temperature"])
      expect(payload).not.toHaveProperty(key)
  },
)

test("an unsupported gateway is remembered, invalid counts and transient failures fall back without retrying", async () => {
  const paths: string[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const model = ((await request.json()) as { model: string }).model
      paths.push(model)
      if (model === "missing") return Response.json({ error: "unknown endpoint" }, { status: 404 })
      if (model === "busy") return Response.json({ error: "try later" }, { status: 503 })
      if (model === "zero") return Response.json({ input_tokens: 0 })
      return Response.json({ input_tokens: -1 })
    },
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LLMClient.Service
      const route = OpenAIResponses.route.with({ endpoint: { baseURL: server.url.toString() } })
      expect(yield* client.countInputTokens!(LLM.request({ model: route.model({ id: "zero" }), prompt: "test" }))).toBe(
        0,
      )
      for (const id of ["missing", "missing", "busy", "invalid"]) {
        expect(
          yield* client.countInputTokens!(LLM.request({ model: route.model({ id }), prompt: "test" })),
        ).toBeUndefined()
      }
      const model = OpenAIChat.route.with({ endpoint: { baseURL: server.url.toString() } }).model({ id: "chat" })
      expect(yield* client.countInputTokens!(LLM.request({ model, prompt: "test" }))).toBeUndefined()
      expect(
        yield* client.countInputTokens!(
          LLM.request({ model: route.model({ id: "overlay" }), prompt: "test", http: { body: { input: [] } } }),
        ),
      ).toBeUndefined()
    }).pipe(Effect.provide(layer)),
  )
  expect(paths).toEqual(["zero", "missing", "busy", "invalid"])
})

test("a stalled count is abandoned without retrying or starting generation", async () => {
  const calls: string[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls.push(new URL(request.url).pathname)
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }))
      return Response.json({ input_tokens: 100 })
    },
  })
  const model = OpenAIResponses.route.with({ endpoint: { baseURL: server.url.toString() } }).model({ id: "test" })
  const count = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LLMClient.Service
      return yield* client.countInputTokens!(LLM.request({ model, prompt: "test" }))
    }).pipe(Effect.provide(layer)),
  )
  expect(count).toBeUndefined()
  expect(calls).toEqual(["/responses/input_tokens"])
}, 8000)
