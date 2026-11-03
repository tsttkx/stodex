import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { LLMClient, Model } from "@stodex-ai/llm"
import { Auth, RequestExecutor } from "@stodex-ai/llm/route"
import { OpenAIChat } from "@stodex-ai/llm/protocols/openai-chat"
import { OpenAIResponses } from "@stodex-ai/llm/protocols/openai-responses"
import { createServer } from "node:http"
import { AutoMode } from "../src/permission/auto-mode"

test.each(["allow", "deny", "disconnect"] as const)(
  "Responses classifier handles real socket interruption: %s",
  async (verdict) => {
    const bodies: Record<string, unknown>[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
        const incomplete = bodies.length === 1 || verdict === "disconnect"
        const args = JSON.stringify({
          thinking: "Fixture review",
          shouldBlock: incomplete ? false : verdict === "deny",
          reason: "Fixture decision",
        })
        const item = { type: "function_call", id: "item", call_id: "call", name: "classify_result", arguments: args }
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const event of [
          { type: "response.created", response: { id: "fixture", status: "in_progress" } },
          { type: "response.reasoning_summary_text.delta", item_id: "reason", delta: "Reviewing action" },
          { type: "response.output_item.added", item: { ...item, arguments: "" } },
          { type: "response.function_call_arguments.delta", item_id: "item", delta: args },
          { type: "response.output_item.done", item },
        ])
          response.write(`data: ${JSON.stringify(event)}\n\n`)
        if (incomplete) {
          setTimeout(() => response.destroy(), 40)
          return
        }
        response.end(
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "fixture", status: "completed" } })}\n\n`,
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("Missing server port")
      const model = Model.make({
        id: "deepseek-v4.1-flash",
        provider: "fixture",
        route: OpenAIResponses.route.with({
          auth: Auth.none,
          endpoint: { baseURL: `http://127.0.0.1:${address.port}` },
          providerOptions: { openai: { reasoningEffort: "high" } },
        }),
        compatibility: {
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "high", "max"], requiresEffort: true },
        },
      })
      const decision = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* LLMClient.Service
          return yield* AutoMode.make(client).classify({
            sessionID: "ses_socket",
            model,
            messages: [],
            tool: "bash",
            args: { command: "node --version" },
          })
        }).pipe(
          Effect.provide(
            LLMClient.layer.pipe(Layer.provide(RequestExecutor.layer.pipe(Layer.provide(FetchHttpClient.layer)))),
          ),
          Effect.provideService(RequestExecutor.RetryLimit, 1),
        ),
      )
      expect(bodies).toHaveLength(2)
      expect(bodies[0]).toEqual(bodies[1])
      expect(bodies[0]?.model).toBe("deepseek-v4.1-flash")
      expect(bodies[0]?.reasoning).toMatchObject({ effort: "high" })
      if (verdict === "allow") expect(decision).toEqual({ behavior: "allow" })
      if (verdict === "deny")
        expect(decision).toMatchObject({ behavior: "deny", message: expect.stringContaining("Fixture decision") })
      if (verdict === "disconnect")
        expect(decision).toMatchObject({
          behavior: "deny",
          message: expect.stringContaining("Failed to read fixture/openai-responses stream"),
        })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
  15000,
)

test.each(["allow", "deny", "invalid", "provider-error"])(
  "Grok high auto mode completes the HTTP classifier round trip: %s",
  async (verdict) => {
    const bodies: Record<string, unknown>[] = []
    const decisions = await Effect.runPromise(Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            bodies.push(await request.json() as Record<string, unknown>)
            if (verdict === "provider-error") return Response.json({ error: { message: "Classifier unavailable" } }, { status: 400 })
            const chunks = [
              {
                id: "classifier-response", object: "chat.completion.chunk", created: 0, model: "grok-4.7",
                choices: [{ index: 0, delta: {
                  role: "assistant",
                  tool_calls: [{ index: 0, id: "classifier", type: "function", function: {
                    name: "classify_result",
                    arguments: JSON.stringify(verdict === "invalid" ? { shouldBlock: "false" } : {
                      thinking: "Fixture classification", shouldBlock: verdict === "deny", reason: "Fixture decision",
                    }),
                  } }],
                }, finish_reason: null }],
              },
              {
                id: "classifier-response", object: "chat.completion.chunk", created: 0, model: "grok-4.7",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              },
            ]
            return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
              headers: { "content-type": "text/event-stream" },
            })
          },
        })),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const client = yield* LLMClient.Service
      const auto = AutoMode.make(client)
      const model = Model.make({
        id: "grok-4.7", provider: "fixture",
        route: OpenAIChat.route.with({
          auth: Auth.none, endpoint: { baseURL: `${server.url}v1` },
          providerOptions: { openai: { reasoningEffort: "high" } },
        }),
        compatibility: { reasoning: true, thinking: {
          mode: "effort", efforts: ["low", "medium", "high", "xhigh"], requiresEffort: true,
        } },
      })
      return yield* Effect.forEach(["bash", "ListMcpResourcesTool"], (tool) => auto.classify({
        sessionID: "ses_transport", model, messages: [], tool,
        args: tool === "bash" ? { command: "docker ps" } : {},
      }))
    }).pipe(
      Effect.provide(LLMClient.layer.pipe(Layer.provide(RequestExecutor.layer.pipe(Layer.provide(FetchHttpClient.layer))))),
      Effect.scoped,
    ))
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body.model).toBe("grok-4.7")
      expect(body.reasoning_effort).toBe("high")
      expect(body.tool_choice).toMatchObject({ type: "function", function: { name: "classify_result" } })
    }
    for (const decision of decisions) {
      if (verdict === "allow") expect(decision).toEqual({ behavior: "allow" })
      if (verdict === "deny") expect(decision).toMatchObject({
        behavior: "deny", message: expect.stringContaining("Fixture decision"),
      })
      if (verdict === "invalid" || verdict === "provider-error") expect(decision).toEqual({
        behavior: "deny", message: "Auto mode classifier is unavailable. The action was not executed.",
      })
    }
  },
)
