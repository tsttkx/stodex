import { expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { asSchema, streamText } from "ai"
import { Effect, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { ToolRegistry } from "@/tool/registry"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { MCP } from "@/mcp"
import { Truncate } from "@/tool/truncate"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionTools } from "@/session/tools"
import { LLMRequestPrep } from "@/session/llm/request"
import { LLMNative } from "@/session/llm/native-request"
import { LLMNativeRuntime } from "@/session/llm/native-runtime"
import { MessageID } from "@/session/schema"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { TestInstance } from "../fixture/fixture"

const names = ["ordinary", "constructor", "toString", "__proto__"]
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      ToolRegistry.node,
      Agent.node,
      Session.node,
      Plugin.node,
      Provider.node,
      Permission.node,
      MCP.node,
      Truncate.node,
      RuntimeFlags.node,
    ]),
    [
      [
        Config.node,
        TestConfig.layer({
          directories: () => InstanceState.directory.pipe(Effect.map((directory) => [path.join(directory, ".stodex")])),
          get: () =>
            Effect.succeed({
              default_agent: "probe",
              agent: {
                probe: { mode: "primary" as const, model: "fixture/model", permission: { "*": "allow" as const } },
              },
            }),
        }),
      ],
      [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true, experimentalBackgroundSubagents: false })],
      [LocationServiceMap.node, locationServiceMapLayer],
    ],
  ),
)

function fixture(
  options: {
    names?: string[]
    filter?: "agent-deny" | "session-deny" | "user-disable"
    target?: string
    npm?: string
  } = {},
) {
  return Effect.gen(function* () {
    const instance = yield* TestInstance
    const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
    for (const name of options.names ?? names) {
      yield* Effect.promise(() =>
        Bun.write(
          path.join(instance.directory, ".stodex", "tools", `${name}.ts`),
          `
        import { tool } from ${JSON.stringify(pluginTool)}
        export default tool({
          description: ${JSON.stringify(`Actual disk tool ${name}`)},
          args: { marker: tool.schema.string().describe(${JSON.stringify(`Input for ${name}`)}) },
          async execute(args) {
            await Bun.write(${JSON.stringify(path.join(instance.directory, "receipts", `${name}.json`))}, JSON.stringify(args));
            return ${JSON.stringify(name)} + ":" + args.marker;
          },
        });
      `,
        ),
      )
    }
    const agents = yield* Agent.Service
    const registry = yield* ToolRegistry.Service
    const sessions = yield* Session.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const original = yield* agents.get("probe")
    const deny = [{ permission: options.target ?? "__proto__", pattern: "*", action: "deny" as const }]
    const agent =
      options.filter === "agent-deny" ? { ...original, permission: [...original.permission, ...deny] } : original
    const session = yield* sessions.create({ title: "owned custom-tool names" })
    const permission = options.filter === "session-deny" ? deny : undefined
    const modalities = { text: true, audio: false, image: false, video: false, pdf: false }
    // Schema decoding produces a deeply readonly value; the session API accepts a mutable model.
    const model: Provider.Model = {
      id: ModelV2.ID.make("model"),
      providerID: ProviderV2.ID.make("fixture"),
      api: { id: "model", npm: options.npm ?? "@ai-sdk/openai-compatible", url: "http://127.0.0.1:1" },
      name: "Fixture",
      release_date: "2026-01-01",
      status: "active",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: modalities,
        output: modalities,
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 4096, output: 1024 },
      options: {},
      headers: {},
    }
    expect(Schema.is(Provider.Model)(model)).toBe(true)
    const message = {
      id: MessageID.ascending(),
      sessionID: session.id,
      role: "assistant" as const,
      time: { created: Date.now() },
      parentID: MessageID.ascending(),
      modelID: model.id,
      providerID: model.providerID,
      mode: agent.name,
      agent: agent.name,
      path: { cwd: instance.directory, root: instance.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    yield* sessions.updateMessage(message)
    const available = yield* SessionTools.resolve({
      agent,
      model,
      session: { ...session, permission },
      processor: {
        message,
        updateToolCall: () => Effect.die("unexpected metadata"),
        completeToolCall: () => Effect.die("unexpected aborted call"),
      },
      bypassAgentCheck: false,
      messages: [],
      promptOps: {
        cancel: () => Effect.die("unexpected cancel"),
        prompt: () => Effect.die("unexpected prompt"),
        resolvePromptParts: () => Effect.die("unexpected prompt parts"),
      },
      hooks: { permissionDenied: () => Effect.die("unexpected permission request") },
    })
    const input: Parameters<typeof LLMRequestPrep.prepare>[0] = {
      sessionID: session.id,
      user: {
        id: MessageID.ascending(),
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: agent.name,
        model: { providerID: model.providerID, modelID: model.id },
        ...(options.filter === "user-disable"
          ? { tools: Object.fromEntries([[options.target ?? "__proto__", false]]) }
          : {}),
      },
      agent,
      permission,
      model,
      provider: {
        id: model.providerID,
        name: "Fixture",
        source: "config",
        env: [],
        options: {},
        models: { [model.id]: model },
      },
      plugin,
      flags,
      auth: undefined,
      system: [],
      messages: [{ role: "user", content: "owned request construction" }],
      tools: available,
      isWorkflow: false,
    }
    const prepared = yield* LLMRequestPrep.prepare(input)
    return { instance, registry, available, input, prepared, model }
  })
}

for (const npm of ["@ai-sdk/openai-compatible", "@ai-sdk/openai"]) {
  it.instance(
    `real custom names survive session/request/native boundaries for ${npm}`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ npm })
        const loaded = yield* setup.registry.all()
        const native = LLMNativeRuntime.nativeTools(setup.prepared.tools, {
          messages: [],
          abort: new AbortController().signal,
        })
        const request = LLMNative.request({
          model: setup.model,
          apiKey: "owned-fixture",
          tools: setup.prepared.tools,
          messages: [],
        })
        for (const name of names) {
          const entry = loaded.find((item) => item.id === name)
          expect(entry?.description).toBe(`Actual disk tool ${name}`)
          expect(entry?.jsonSchema).toMatchObject({
            properties: { marker: { type: "string", description: `Input for ${name}` } },
            required: ["marker"],
          })
          expect(Object.hasOwn(setup.available, name)).toBe(true)
          expect(Object.keys(setup.available)).toContain(name)
          expect(Object.hasOwn(setup.prepared.tools, name)).toBe(true)
          expect(Object.keys(setup.prepared.tools)).toContain(name)
          const selected = setup.prepared.tools[name]
          expect(asSchema(selected.inputSchema).jsonSchema).toMatchObject({
            properties: { marker: { type: "string", description: `Input for ${name}` } },
            required: ["marker"],
          })
          if (npm === "@ai-sdk/openai") expect(selected.strict).toBe(false)
          if (!selected.execute) throw new Error(`Missing execute: ${name}`)
          const result = yield* Effect.promise(() =>
            Promise.resolve(
              selected.execute!(
                { marker: "verified" },
                { toolCallId: `call-${name}`, messages: [], abortSignal: new AbortController().signal },
              ),
            ),
          )
          expect(result).toMatchObject({ output: `${name}:verified` })
          expect(
            yield* Effect.promise(() =>
              Bun.file(path.join(setup.instance.directory, "receipts", `${name}.json`)).json(),
            ),
          ).toEqual({ marker: "verified" })
          expect(Object.hasOwn(native, name)).toBe(true)
          expect(request.tools.find((entry) => entry.name === name)?.inputSchema).toMatchObject({
            properties: { marker: { type: "string" } },
          })
          expect(yield* native[name].execute({ marker: "native" }, { id: `native-${name}`, name })).toMatchObject({
            output: `${name}:native`,
          })
        }
      }),
    30000,
  )
}

for (const filter of ["agent-deny", "session-deny", "user-disable"] as const) {
  for (const target of names) {
    it.instance(
      `${filter} excludes only ${target} through the real tool chain`,
      () =>
        Effect.gen(function* () {
          const setup = yield* fixture({ filter, target })
          expect((yield* setup.registry.all()).some((entry) => entry.id === target)).toBe(true)
          // Session resolution retains definitions; request preparation applies the deny/disable filter.
          expect(Object.hasOwn(setup.available, target)).toBe(true)
          expect(Object.hasOwn(setup.prepared.tools, target)).toBe(false)
          expect(
            Object.keys(setup.prepared.tools)
              .filter((name) => names.includes(name))
              .toSorted(),
          ).toEqual(names.filter((name) => name !== target).toSorted())
          const native = LLMNativeRuntime.nativeTools(setup.prepared.tools, {
            messages: [],
            abort: new AbortController().signal,
          })
          expect(Object.hasOwn(native, target)).toBe(false)
          expect(
            LLMNative.request({
              model: setup.model,
              apiKey: "owned-fixture",
              tools: setup.prepared.tools,
              messages: [],
            }).tools.some((entry) => entry.name === target),
          ).toBe(false)
        }),
      30000,
    )
  }
}

it.instance(
  "ordinary-only and empty request tool sets remain valid",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ names: ["ordinary"] })
      expect(Object.keys(setup.prepared.tools).filter((name) => names.includes(name))).toEqual(["ordinary"])
      const empty = yield* LLMRequestPrep.prepare({ ...setup.input, tools: {} })
      expect(Object.keys(empty.tools)).toEqual([])
      expect(
        Object.keys(LLMNativeRuntime.nativeTools(empty.tools, { messages: [], abort: new AbortController().signal })),
      ).toEqual([])
      expect(
        LLMNative.request({ model: setup.model, apiKey: "owned-fixture", tools: empty.tools, messages: [] }).tools,
      ).toEqual([])
    }),
  30000,
)

it.instance(
  "the actual first model HTTP request includes all four custom tool definitions",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      const received = Promise.withResolvers<unknown>()
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
              if (new URL(request.url).pathname !== "/chat/completions")
                return new Response("Unexpected fixture route", { status: 404 })
              received.resolve(await request.json())
              return new Response(
                `data: ${JSON.stringify({ id: "owned-response", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta: { content: "owned success" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "owned-response", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
                { headers: { "Content-Type": "text/event-stream" } },
              )
            },
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      const response = streamText({
        model: createOpenAICompatible({ name: "owned", baseURL: server.url.origin, apiKey: "owned-fixture" })("model"),
        messages: setup.prepared.messages,
        tools: setup.prepared.tools,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(5000),
      })
      expect(yield* Effect.promise(() => response.text).pipe(Effect.timeout("6 seconds"))).toBe("owned success")
      const body = yield* Effect.promise(() => received.promise).pipe(Effect.timeout("5 seconds"))
      const decoded = Schema.decodeUnknownSync(
        Schema.Struct({
          tools: Schema.Array(
            Schema.Struct({
              type: Schema.Literal("function"),
              function: Schema.Struct({ name: Schema.String, description: Schema.String, parameters: Schema.Unknown }),
            }),
          ),
        }),
      )(body)
      expect(
        decoded.tools
          .filter((entry) => names.includes(entry.function.name))
          .map((entry) => entry.function.name)
          .toSorted(),
      ).toEqual(names.toSorted())
      for (const name of names)
        expect(decoded.tools.find((entry) => entry.function.name === name)?.function.parameters).toMatchObject({
          properties: { marker: { type: "string" } },
          required: ["marker"],
        })
    }),
  30000,
)
