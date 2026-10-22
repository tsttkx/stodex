import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { LLMClient, Model } from "@stodex-ai/llm"
import { Auth, RequestExecutor } from "@stodex-ai/llm/route"
import { OpenAIChat } from "@stodex-ai/llm/protocols/openai-chat"
import { AutoMode } from "../src/permission/auto-mode"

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
