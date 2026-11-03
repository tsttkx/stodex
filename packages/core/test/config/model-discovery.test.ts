import { expect } from "bun:test"
import { Context, Effect, Fiber, Layer, Queue, Schema, Stream } from "effect"
import { Catalog } from "@stodex-ai/core/catalog"
import { Config } from "@stodex-ai/core/config"
import { ConfigProviderPlugin } from "@stodex-ai/core/config/plugin/provider"
import { EventV2 } from "@stodex-ai/core/event"
import { Global } from "@stodex-ai/core/global"
import { ModelV2 } from "@stodex-ai/core/model"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { PluginV2 } from "@stodex-ai/core/plugin"
import { PluginHost } from "@stodex-ai/core/plugin/host"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionRunnerModel } from "@stodex-ai/core/session/runner/model"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { LLM } from "@stodex-ai/llm"
import { LLMClient, RequestExecutor } from "@stodex-ai/llm/route"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)

const realDiscovery = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(Effect.promise(tmpdir), (directory) =>
    Effect.promise(() => directory[Symbol.asyncDispose]()),
  )
  const services = yield* Layer.build(
    ModelDiscovery.layerWith().pipe(Layer.provide(Global.layerWith({ cache: directory.path }))),
  )
  return Context.get(services, ModelDiscovery.Service)
})

const addPlugin = Effect.fn(function* (
  info: unknown,
  discovery: ModelDiscovery.Interface,
  afterReload: Effect.Effect<void> = Effect.void,
) {
  const plugin = yield* PluginV2.Service
  const host = yield* PluginHost.make(plugin)
  yield* ConfigProviderPlugin.Plugin.effect({
    ...host,
    catalog: { ...host.catalog, reload: () => host.catalog.reload().pipe(Effect.ensuring(afterReload)) },
  }).pipe(
    Effect.provideService(ModelDiscovery.Service, discovery),
    Effect.provideService(
      Config.Service,
      Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({ type: "document", info: Schema.decodeUnknownSync(Config.Info)(info) }),
          ]),
      }),
    ),
  )
})

function required<T>(value: T | undefined) {
  if (value === undefined) throw new Error("Expected configured model")
  return value
}

it.live(
  "discovery refresh automatically reloads configured models, merges capabilities and preserves the HTTP wire ID",
  () =>
    Effect.gen(function* () {
      const gate = Promise.withResolvers<void>()
      const mode = { value: "good" }
      const reloads = yield* Queue.unbounded<void>()
      const listed: string[] = []
      const sent: { path: string; authorization: string | null; body: Record<string, unknown> }[] = []
      const modelID = ModelV2.ID.make("Vendor/Alias-v1:Fast")
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
              const pathname = new URL(request.url).pathname
              if (request.method === "GET") {
                listed.push(pathname)
                await gate.promise
                if (mode.value === "failure") return new Response("", { status: 503 })
                return Response.json({
                  data: [
                    {
                      id: modelID,
                      original_model: "canonical-original",
                      context_window: mode.value === "invalid" ? 100 : mode.value === "recovered" ? 72000 : 64000,
                      max_output_tokens: 16000,
                      supports_tool_calls: false,
                      supports_reasoning: true,
                      effort: { supported_levels: ["low", "high"], default_level: "high" },
                    },
                    { id: "unconfigured-endpoint-model", supports_reasoning: true },
                  ],
                })
              }
              const body = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(await request.json())
              sent.push({ path: pathname, authorization: request.headers.get("authorization"), body })
              return new Response(
                `data: ${JSON.stringify({
                  id: "reply",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: body.model,
                  choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
                })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              )
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const discovery = yield* realDiscovery
      const catalog = yield* Catalog.Service
      const events = yield* EventV2.Service
      yield* catalog.transform((editor) => {
        editor.model.update(ProviderV2.ID.make("catalog"), ModelV2.ID.make("canonical-original"), (model) => {
          model.name = "Catalog display name"
          model.api.id = ModelV2.ID.make("incorrect-catalog-wire-id")
          model.requestModelId = "incorrect-legacy-wire-id"
          model.request.body.model = "incorrect-body-model"
          model.limit = { context: 128000, output: 32000 }
          model.capabilities = { tools: true, reasoning: true, input: ["text", "image"], output: ["text"] }
          model.cost = [{ input: 2, output: 4, cache: { read: 1, write: 1 } }]
        })
      })
      const input = {
        providerName: "Relay",
        catalogProvider: "catalog",
        model: modelID,
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "integration-test-key",
        apiFormat: "openai_chat" as const,
      }
      yield* addPlugin(
        {
          model: `relay/${modelID}`,
          models: [
            { ...input, autoCompactTokens: 20000 },
            { ...input, providerName: "Explicit", effort: ["none", "max"], contextWindow: 90000 },
          ],
          providers: {
            explicit: {
              models: {
                [modelID]: {
                  capabilities: { tools: true },
                  limit: { output: 4096 },
                  requestModelId: "another-incorrect-wire-id",
                  request: { body: { model: "incorrect-override-model" } },
                },
              },
            },
          },
        },
        discovery,
        Queue.offer(reloads, undefined).pipe(Effect.asVoid),
      ).pipe(Effect.timeout(1000))
      const initial = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))
      expect(initial.id).toBe(modelID)
      expect(initial.limit.context).toBe(65536)
      expect(initial.effortInfo?.status).toBe("unknown")
      const updated = yield* events
        .subscribe(Catalog.Event.Updated)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      gate.resolve()
      yield* Fiber.join(updated).pipe(Effect.timeout(3000))
      yield* Queue.take(reloads)
      const discovered = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))
      expect(discovered.name).toBe("Catalog display name")
      expect(discovered.limit).toEqual({ context: 64000, output: 16000 })
      expect(discovered.capabilities).toEqual({
        tools: false,
        reasoning: true,
        input: ["text", "image"],
        output: ["text"],
      })
      expect(discovered.cost[0]?.input).toBe(2)
      expect(discovered.variants.map((variant) => String(variant.id))).toEqual(["low", "high"])
      expect(discovered.request.variant).toBe("high")
      expect(discovered.effortInfo).toEqual({ status: "known", source: "endpoint" })
      const explicit = required(yield* catalog.model.get(ProviderV2.ID.make("explicit"), modelID))
      expect(explicit.limit).toEqual({ context: 90000, output: 4096 })
      expect(explicit.capabilities.tools).toBe(true)
      expect(explicit.variants.map((variant) => String(variant.id))).toEqual(["none", "max"])
      expect(explicit.effortInfo).toEqual({ status: "known", source: "config" })
      expect((yield* catalog.model.available()).map((model) => `${model.providerID}/${model.id}`).sort()).toEqual([
        `explicit/${modelID}`,
        `relay/${modelID}`,
      ])
      expect(listed).toEqual(["/v1/models"])
      for (const model of [discovered, explicit]) {
        expect(model.api.id).toBe(modelID)
        expect(model.requestModelId).toBeUndefined()
        const resolved = yield* SessionRunnerModel.resolve(
          { model: { providerID: model.providerID, id: model.id } } as SessionSchema.Info,
          model,
        )
        yield* LLMClient.generate(
          LLM.request({ model: resolved, prompt: "Hello", ...SessionRunnerModel.runtimeOptions(resolved) }),
        ).pipe(Effect.provide(LLMClient.layer.pipe(Layer.provide(RequestExecutor.fetchLayer))))
      }
      expect(sent).toHaveLength(2)
      expect(sent.map((item) => item.body.model)).toEqual([modelID, modelID])
      expect(sent.map((item) => item.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions"])
      expect(sent.map((item) => item.authorization)).toEqual([
        "Bearer integration-test-key",
        "Bearer integration-test-key",
      ])
      expect(sent[0]?.body.reasoning_effort).toBe("high")
      mode.value = "failure"
      yield* discovery.refresh(input)
      const retained = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))
      expect(retained.limit).toEqual(discovered.limit)
      expect(retained.variants).toEqual(discovered.variants)
      expect(retained.api.id).toBe(modelID)

      // A valid response may conflict with explicit compaction settings. Keep
      // the usable catalog and keep listening so a later refresh can recover.
      mode.value = "invalid"
      yield* discovery.refresh(input)
      yield* Queue.take(reloads).pipe(Effect.timeout(3000))
      expect((yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))?.limit).toEqual(discovered.limit)
      mode.value = "recovered"
      yield* discovery.refresh(input)
      yield* Queue.take(reloads).pipe(Effect.timeout(3000))
      const recovered = required(yield* catalog.model.get(ProviderV2.ID.make("relay"), modelID))
      expect(recovered.limit.context).toBe(72000)
      expect(recovered.api.id).toBe(modelID)
    }),
  15000,
)
