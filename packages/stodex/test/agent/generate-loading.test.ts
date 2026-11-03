import { expect, test } from "bun:test"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Effect } from "effect"
import { Agent } from "../../src/agent/agent"
import { withTmpdirInstance } from "../fixture/fixture"
import { OtelTracer } from "@effect/opentelemetry/Tracer"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"

for (const telemetry of [false, true])
test(`legacy agent generation preserves configuration and enabled=${telemetry} tracing`, async () => {
  const exported = new InMemorySpanExporter()
  const tracing = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exported)] })
  const generated = {
    identifier: "regression-reviewer",
    whenToUse: "Review the requested regression.",
    systemPrompt: "Inspect the changed code and its tests.",
  }
  const hits: { body: Record<string, unknown>; authorization: string | null }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      hits.push({ body: await request.json() as Record<string, unknown>, authorization: request.headers.get("authorization") })
      return Response.json({
        id: "chatcmpl-generated-agent",
        object: "chat.completion",
        created: 1,
        model: "generator-model",
        choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(generated) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })
    },
  })
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        return yield* agents.generate({
          description: "Review startup changes",
          model: { providerID: ProviderV2.ID.make("generator"), modelID: ModelV2.ID.make("generator-model") },
        })
      }).pipe(
        withTmpdirInstance({
          config: {
            formatter: false,
            lsp: false,
            experimental: { openTelemetry: telemetry },
            provider: {
              generator: {
                npm: "@ai-sdk/openai-compatible",
                options: { baseURL: provider.url.origin + "/v1", apiKey: "generation-test" },
                models: { "generator-model": { limit: { context: 32000, output: 1024 } } },
              },
            },
          },
        }),
        Effect.scoped,
        Effect.provide(LayerNode.compile(Agent.node)),
        Effect.provideService(OtelTracer, tracing.getTracer("generation-regression")),
      ),
    )
    expect(result).toEqual(generated)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.authorization).toBe("Bearer generation-test")
    expect(hits[0]?.body.model).toBe("generator-model")
    expect(hits[0]?.body.temperature).toBe(0.3)
    expect(JSON.stringify(hits[0]?.body.messages)).toContain("Review startup changes")
    expect(hits[0]?.body.response_format).toBeDefined()
    await tracing.forceFlush()
    const spans = exported.getFinishedSpans()
    expect(spans.some(span => span.name === "ai.generateObject")).toBe(telemetry)
    expect(spans.some(span => span.attributes["ai.prompt.messages"] !== undefined)).toBe(telemetry)
  } finally {
    await provider.stop(true)
    await tracing.shutdown()
  }
}, 30_000)
