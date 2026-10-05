import { afterEach, expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { asSchema } from "ai"
import { Cause, Effect, Exit } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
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
import { MessageID } from "@/session/schema"
import { debugAgent } from "@/cli/cmd/debug/agent.handler"
import { CliError } from "@/cli/effect-cmd"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { TestInstance, disposeAllInstances } from "../fixture/fixture"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      ToolRegistry.node,
      Agent.node,
      Session.node,
      SessionProjector.node,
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
          directories: () =>
            InstanceState.directory.pipe(
              Effect.map((directory) => [path.join(directory, "global"), path.join(directory, ".stodex")]),
            ),
          get: () =>
            InstanceState.directory.pipe(
              Effect.map((directory) => {
                const plugins = ["first", "last"].map(
                  (name) => pathToFileURL(path.join(directory, "plugins", `${name}.ts`)).href,
                )
                return {
                  default_agent: "probe",
                  agent: {
                    probe: { mode: "primary" as const, model: "fixture/model", permission: { "*": "allow" as const } },
                    denied: {
                      mode: "primary" as const,
                      model: "fixture/model",
                      permission: { "*": "allow" as const, shared: "deny" as const, ["__proto__"]: "deny" as const },
                    },
                    ask_denied: {
                      mode: "primary" as const,
                      model: "fixture/model",
                      permission: { "*": "allow" as const, read: { secret: "deny" as const } },
                    },
                  },
                  plugin: plugins,
                  plugin_origins: plugins.map((spec) => ({
                    spec,
                    source: path.join(directory, "stodex.json"),
                    scope: "local" as const,
                  })),
                }
              }),
            ),
        }),
      ],
      [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true, experimentalBackgroundSubagents: false })],
      [LocationServiceMap.node, locationServiceMapLayer],
    ],
  ),
)

afterEach(disposeAllInstances)

for (const scenario of [
  { id: "disk_pair", source: "local", field: "local", count: 2 },
  { id: "plugin_pair", source: "last", field: "last", count: 2 },
  { id: "shared", source: "last", field: "last", count: 4 },
  { id: "unique", source: "last", field: "last", count: 1 },
  { id: "read", source: "last", field: "last", count: 2 },
  { id: "asking", source: "last", field: "last", count: 2 },
  { id: "__proto__", source: "local", field: "local", count: 1 },
]) {
  it.instance(
    `debug selects the same effective ${scenario.id} definition as SessionTools`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare()
        const registry = yield* ToolRegistry.Service
        expect((yield* registry.all()).filter((item) => item.id === scenario.id)).toHaveLength(scenario.count)
        const selected = fixture.tools[scenario.id]
        if (!selected?.execute) throw new Error(`Actual Session tool ${scenario.id} missing`)
        expect(selected.description).toBe(scenario.source)
        const schema = yield* Effect.promise(() => Promise.resolve(asSchema(selected.inputSchema).jsonSchema))
        expect(schema).toMatchObject({ properties: { [scenario.field]: { type: "string" } } })
        const result = yield* Effect.promise(async () =>
          selected.execute!(
            { run: "session", [scenario.field]: "accepted" },
            { toolCallId: `call-${scenario.id}`, messages: [], abortSignal: new AbortController().signal },
          ),
        )
        expect(result).toMatchObject({
          output: `${scenario.source}:accepted`,
          metadata: { source: scenario.source, parameter: scenario.field, received: "accepted", truncated: false },
        })
        yield* debugAgent({
          name: "probe",
          tool: scenario.id,
          params: JSON.stringify({ run: "debug", [scenario.field]: "accepted" }),
        })
        expect(yield* receipt(fixture.directory, scenario.id, "debug")).toMatchObject({
          source: scenario.source,
          args: { run: "debug", [scenario.field]: "accepted" },
          result: {
            output: `${scenario.source}:accepted`,
            metadata: { source: scenario.source, parameter: scenario.field, received: "accepted" },
          },
          context: { agent: "probe", directory: fixture.directory },
        })
      }),
    30_000,
  )
}

it.instance("debug passes arguments to the final implementation's own validation", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare()
    const exit = yield* debugAgent({
      name: "probe",
      tool: "plugin_pair",
      params: JSON.stringify({ run: "invalid", first: "only the first implementation accepts this" }),
    }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("last parameter is required")
    expect(yield* receipt(fixture.directory, "plugin_pair", "invalid", "entered")).toMatchObject({ source: "last" })
    expect(
      yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "receipts/plugin_pair-invalid.json")).exists()),
    ).toBe(false)
  }),
)

for (const scenario of [
  { name: "probe", id: "missing_tool" },
  { name: "denied", id: "shared" },
]) {
  it.instance(`debug preserves the ${scenario.id} unavailable boundary for ${scenario.name}`, () =>
    Effect.gen(function* () {
      const fixture = yield* prepare()
      const exit = yield* debugAgent({
        name: scenario.name,
        tool: scenario.id,
        params: JSON.stringify({ run: "blocked", last: "must not execute" }),
      }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(CliError)
        expect(Cause.squash(exit.cause)).toMatchObject({ exitCode: 1 })
      }
      expect(
        yield* Effect.promise(() =>
          Bun.file(path.join(fixture.directory, `receipts/${scenario.id}-blocked.entered.json`)).exists(),
        ),
      ).toBe(false)
    }),
  )
}

it.instance("the final debug tool retains context.ask denial before completing its action", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare()
    const exit = yield* debugAgent({
      name: "ask_denied",
      tool: "asking",
      params: JSON.stringify({ run: "blocked", last: "must not complete" }),
    }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.DeniedError)
    expect(yield* receipt(fixture.directory, "asking", "blocked", "entered")).toMatchObject({ source: "last" })
    expect(
      yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "receipts/asking-blocked.json")).exists()),
    ).toBe(false)
  }),
)

it.instance("debug rejects a disabled __proto__ tool before creating a session", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare()
    const agents = yield* Agent.Service
    const registry = yield* ToolRegistry.Service
    const sessions = yield* Session.Service
    const agent = yield* agents.get("denied")
    const available = yield* registry.tools({
      providerID: ProviderV2.ID.make("fixture"),
      modelID: ModelV2.ID.make("model"),
      agent,
    })
    expect(available.some((tool) => tool.id === "__proto__")).toBe(true)
    expect(agent.permission).toContainEqual({ permission: "__proto__", pattern: "*", action: "deny" })
    expect(
      Permission.disabled(
        available.map((tool) => tool.id),
        agent.permission,
      ).has("__proto__"),
    ).toBe(true)
    const before = (yield* sessions.list()).map((session) => session.id).sort()
    expect(before).toHaveLength(1)
    process.stdout.write("DEBUG_TOOL_LIST_BEGIN\n")
    yield* debugAgent({ name: "denied" })
    process.stdout.write("DEBUG_TOOL_LIST_END\n")
    expect((yield* sessions.list()).map((session) => session.id).sort()).toEqual(before)
    const exit = yield* debugAgent({
      name: "denied",
      tool: "__proto__",
      params: JSON.stringify({ run: "blocked", local: "must not execute" }),
    }).pipe(Effect.exit)
    const entered = yield* Effect.promise(() =>
      Bun.file(path.join(fixture.directory, "receipts/__proto__-blocked.entered.json")).exists(),
    )
    const after = (yield* sessions.list()).map((session) => session.id).sort()
    process.stdout.write(
      `DEBUG_TOOL_DENY ${JSON.stringify({ failed: Exit.isFailure(exit), entered, before, after })}\n`,
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(CliError)
    expect(entered).toBe(false)
    expect(after).toEqual(before)
  }),
)

function prepare() {
  return Effect.gen(function* () {
    const instance = yield* TestInstance
    const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
    const definition = (id: string, source: string) => `tool({
      description: ${JSON.stringify(source)},
      args: { run: tool.schema.string(), ${source}: tool.schema.string() },
      async execute(args, context) {
        const base = ${JSON.stringify(path.join(instance.directory, "receipts", id))} + '-' + args.run;
        const data = { source: ${JSON.stringify(source)}, args, context: { sessionID: context.sessionID, messageID: context.messageID, agent: context.agent, directory: context.directory } };
        await Bun.write(base + '.entered.json', JSON.stringify(data));
        if (typeof args[${JSON.stringify(source)}] !== 'string') throw new Error(${JSON.stringify(`${source} parameter is required`)});
        ${id === "asking" && source === "last" ? "await context.ask({ permission: 'read', patterns: ['secret'], always: [], metadata: {} });" : ""}
        const result = { output: ${JSON.stringify(source)} + ':' + args[${JSON.stringify(source)}], metadata: { source: ${JSON.stringify(source)}, parameter: ${JSON.stringify(source)}, received: args[${JSON.stringify(source)}] } };
        await Bun.write(base + '.json', JSON.stringify({ ...data, result }));
        return result;
      }
    })`
    for (const directory of ["global", ".stodex"]) {
      for (const id of directory === "global" ? ["disk_pair", "shared"] : ["disk_pair", "shared", "__proto__"]) {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(instance.directory, directory, "tools", `${id}.ts`),
            `import { tool } from ${JSON.stringify(pluginTool)}\nexport default ${definition(id, directory === "global" ? "global" : "local")}\n`,
          ),
        )
      }
    }
    for (const name of ["first", "last"]) {
      const ids =
        name === "last" ? ["plugin_pair", "shared", "unique", "read", "asking"] : ["plugin_pair", "shared", "asking"]
      yield* Effect.promise(() =>
        Bun.write(
          path.join(instance.directory, "plugins", `${name}.ts`),
          `import { tool } from ${JSON.stringify(pluginTool)}\nexport default { id: ${JSON.stringify(`test.debug-selection-${name}`)}, server: async () => ({ tool: { ${ids.map((id) => `${id}: ${definition(id, name)}`).join(",")} } }) }\n`,
        ),
      )
    }
    const agents = yield* Agent.Service
    const sessions = yield* Session.Service
    const agent = yield* agents.get("probe")
    const session = yield* sessions.create({ title: "debug tool selection regression" })
    const modalities = { text: true, audio: false, image: false, video: false, pdf: false }
    const model: Provider.Model = {
      id: ModelV2.ID.make("model"),
      providerID: ProviderV2.ID.make("fixture"),
      api: { id: "model", npm: "@ai-sdk/openai-compatible", url: "http://unused.invalid" },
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
    const tools = yield* SessionTools.resolve({
      agent,
      model,
      session,
      processor: {
        message,
        updateToolCall: () => Effect.die("unexpected metadata progress"),
        completeToolCall: () => Effect.die("unexpected aborted call"),
      },
      bypassAgentCheck: false,
      messages: [],
      promptOps: {
        cancel: () => Effect.die("unexpected cancel"),
        prompt: () => Effect.die("unexpected prompt"),
        resolvePromptParts: () => Effect.die("unexpected prompt parts"),
      },
      hooks: { permissionDenied: () => Effect.die("unexpected automatic permission denial") },
    })
    return { directory: instance.directory, tools }
  })
}

function receipt(directory: string, id: string, run: string, stage?: "entered") {
  return Effect.promise(async () => {
    const result: unknown = await Bun.file(
      path.join(directory, "receipts", `${id}-${run}${stage ? `.${stage}` : ""}.json`),
    ).json()
    return result
  })
}
