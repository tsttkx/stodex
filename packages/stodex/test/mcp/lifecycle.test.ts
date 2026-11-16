import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  type ElicitRequestParams,
  type ElicitResult,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Location } from "@stodex-ai/core/location"
import { Hook } from "@stodex-ai/core/hook"
import { QuestionV2 } from "@stodex-ai/core/question"
import { MCPInstructions } from "@stodex-ai/core/mcp-instructions"
import { MCPResource } from "@stodex-ai/core/mcp-resource"
import { MCPTools } from "@stodex-ai/core/mcp-tools"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Project } from "@stodex-ai/core/project"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Tool as CoreTool } from "@stodex-ai/core/tool/tool"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import type { MCP as MCPNS } from "../../src/mcp/index"
import { MCP } from "../../src/mcp/index"
import { MCPInstructionsAdapter } from "../../src/mcp/instructions-adapter"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { InstanceStore } from "../../src/project/instance-store"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { SessionID } from "../../src/session/schema"
import { Config } from "../../src/config/config"

const it = testEffect(LayerNode.compile(LayerNode.group([MCP.node, Config.node])))
const startup = testEffect(AppNodeBuilder.build(LayerNode.group([InstanceStore.node, MCP.node, CrossSpawnSpawner.node]), [
  [InstanceStore.bootstrapNode, InstanceBootstrap.node],
]))
const stdioFixture = path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")
const headersHelperFixture = path.join(import.meta.dir, "../fixture/mcp-headers-helper.ts")

type Page<T> = { items: T[]; nextCursor?: string }

interface LifecycleServerState {
  tools: Tool[]
  prompts: Array<{ name: string; description?: string }>
  resources: Array<{ name: string; uri: string; description?: string }>
  resourceTemplates: Array<{ name: string; uriTemplate: string; description?: string }>
  toolPages?: Record<string, Page<Tool>>
  promptPages?: Record<string, Page<{ name: string; description?: string }>>
  resourcePages?: Record<string, Page<{ name: string; uri: string; description?: string }>>
  resourceTemplatePages?: Record<string, Page<{ name: string; uriTemplate: string; description?: string }>>
  listToolsError?: string
  toolListGate?: Promise<void>
  toolListRequests: number
  requestDelay?: number
  toolCallDelay?: number
  roots?: Array<{ uri: string; name?: string }>
  requests: string[]
  requestHeaders: Array<Record<string, string>>
  aborted: number
  elicitation?: ElicitRequestParams
  elicitationResult?: ElicitResult
}

function lifecycleServer(input?: { capabilities?: ServerCapabilities; instructions?: string; requestRoots?: boolean }) {
  const capabilities = input?.capabilities ?? { tools: {}, prompts: {}, resources: {} }
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const state: LifecycleServerState = {
        tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
        prompts: [],
        resources: [],
        resourceTemplates: [],
        requests: [],
        requestHeaders: [],
        aborted: 0,
        toolListRequests: 0,
      }

      const makeProtocol = async () => {
        const protocol = new Server(
          { name: "mcp-lifecycle", version: "1.0.0" },
          { capabilities, instructions: input?.instructions },
        )
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
        })

        if (capabilities.tools) {
          protocol.setRequestHandler(ListToolsRequestSchema, async (request) => {
            state.toolListRequests++
            if (state.toolListGate) await state.toolListGate
            if (state.listToolsError) throw new Error(state.listToolsError)
            const page = state.toolPages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({ tools: page?.items ?? state.tools, nextCursor: page?.nextCursor })
          })
          protocol.setRequestHandler(CallToolRequestSchema, async (request) => {
            if (state.toolCallDelay) await Bun.sleep(state.toolCallDelay)
            if (state.elicitation) {
              const elicitation = state.elicitation
              state.elicitationResult = await protocol.elicitInput(elicitation)
            }
            return {
              content: [{ type: "text", text: `called:${JSON.stringify(request.params.arguments ?? {})}` }],
            }
          })
        }
        if (capabilities.prompts) {
          protocol.setRequestHandler(ListPromptsRequestSchema, (request) => {
            const page = state.promptPages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({ prompts: page?.items ?? state.prompts, nextCursor: page?.nextCursor })
          })
          protocol.setRequestHandler(GetPromptRequestSchema, async () => {
            if (state.requestDelay) await Bun.sleep(state.requestDelay)
            return { messages: [{ role: "user", content: { type: "text", text: "prompt result" } }] }
          })
        }
        if (capabilities.resources) {
          protocol.setRequestHandler(ListResourcesRequestSchema, (request) => {
            const page = state.resourcePages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({ resources: page?.items ?? state.resources, nextCursor: page?.nextCursor })
          })
          protocol.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => {
            const page = state.resourceTemplatePages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({
              resourceTemplates: page?.items ?? state.resourceTemplates,
              nextCursor: page?.nextCursor,
            })
          })
          protocol.setRequestHandler(ReadResourceRequestSchema, async (request) => {
            if (state.requestDelay) await Bun.sleep(state.requestDelay)
            return { contents: [{ uri: request.params.uri, text: "resource result" }] }
          })
        }

        protocol.oninitialized = () => {
          if (!input?.requestRoots) return
          if (!protocol.getClientCapabilities()?.roots) return
          void Bun.sleep(25)
            .then(() => protocol.listRoots())
            .then((result) => {
              state.roots = result.roots
            })
            .catch(() => {})
        }
        await protocol.connect(transport)
        return { protocol, transport }
      }

      let current = await makeProtocol()
      const http = Bun.serve({
        port: 0,
        fetch(request) {
          state.requests.push(request.method)
          state.requestHeaders.push(Object.fromEntries(request.headers.entries()))
          request.signal.addEventListener("abort", () => state.aborted++)
          return current.transport.handleRequest(request)
        },
      })

      return {
        state,
        url: http.url.toString(),
        sendToolListChanged: () => current.protocol.sendToolListChanged(),
        restart: async () => {
          current = await makeProtocol()
        },
        close: async () => {
          await current.protocol.close().catch(() => {})
          http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}

startup.live("session bootstrap starts MCP before the first prompt without waiting for slow tool discovery", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const gate = Promise.withResolvers<void>()
    server.state.toolListGate = gate.promise
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    const directory = yield* tmpdirScoped({ config: {
      mcp: { early: { type: "remote", url: server.url, oauth: false } },
    } })
    const instances = yield* InstanceStore.Service
    const mcp = yield* MCP.Service
    // A held tools/list must neither block opening nor require a UI status poll.
    yield* instances.load({ directory }).pipe(Effect.timeout("5 seconds"))
    yield* pollWithTimeout(
      Effect.sync(() => server.state.toolListRequests === 1 ? true : undefined),
      "bootstrap did not start MCP discovery",
    )
    const tools = yield* instances.provide({ directory }, mcp.tools()).pipe(Effect.forkScoped())
    gate.resolve()
    expect(Object.keys(yield* Fiber.join(tools))).toHaveLength(1)
    expect(server.state.toolListRequests).toBe(1)
    yield* instances.disposeDirectory(directory)
  }),
)

startup.live("background MCP snapshots and selected waits do not block on unrelated servers", () =>
  Effect.gen(function* () {
    const fast = yield* lifecycleServer({ capabilities: { tools: {} } })
    const slow = yield* lifecycleServer({ capabilities: { tools: {} } })
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    fast.state.toolListGate = gates[0]!.promise
    slow.state.toolListGate = gates[1]!.promise
    yield* Effect.addFinalizer(() => Effect.sync(() => gates.forEach((gate) => gate.resolve())))
    const directory = yield* tmpdirScoped({ config: { mcp: {
      fast: { type: "remote", url: fast.url, oauth: false },
      slow: { type: "remote", url: slow.url, oauth: false },
    } } })
    const instances = yield* InstanceStore.Service
    const mcp = yield* MCP.Service
    yield* instances.load({ directory })
    const provide = <A, E>(effect: Effect.Effect<A, E>) => instances.provide({ directory }, effect)
    yield* pollWithTimeout(Effect.sync(() => fast.state.toolListRequests && slow.state.toolListRequests ? true : undefined),
      "both servers must start discovery")
    expect(yield* provide(mcp.pending!())).toEqual(["fast", "slow"])
    expect(yield* provide(mcp.tools(undefined, true)).pipe(Effect.timeout("1 second"))).toEqual({})
    const blocked = yield* provide(mcp.tools()).pipe(Effect.forkScoped())
    const cancelled = yield* provide(mcp.waitForServers!(["slow"])).pipe(Effect.forkScoped())
    yield* Fiber.interrupt(cancelled)
    gates[0]!.resolve()
    yield* provide(mcp.waitForServers!(["fast"])).pipe(Effect.timeout("1 second"))
    expect(Object.keys(yield* provide(mcp.tools(undefined, true)))).toEqual(["fast_test_tool"])
    expect(yield* provide(mcp.pending!())).toEqual(["slow"])
    expect(blocked.pollUnsafe()).toBeUndefined()
    gates[1]!.resolve()
    expect(Object.keys(yield* Fiber.join(blocked))).toHaveLength(2)
    expect([fast.state.toolListRequests, slow.state.toolListRequests]).toEqual([1, 1])
    yield* instances.disposeDirectory(directory)
  }),
)

function hangingLifecycleServer() {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const protocol = new Server({ name: "mcp-lifecycle-hanging", version: "1.0.0" }, { capabilities: { tools: {} } })
      protocol.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({ tools: [] }))
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      await protocol.connect(transport)
      const requests: string[] = []
      let aborted = 0
      const http = Bun.serve({
        port: 0,
        fetch(request) {
          requests.push(request.method)
          request.signal.addEventListener("abort", () => aborted++)
          return new Promise<Response>(() => {})
        },
      })
      return {
        requests,
        aborted: () => aborted,
        url: http.url.toString(),
        close: async () => {
          await protocol.close().catch(() => {})
          http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}

function websocketLifecycleServer() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const requestHeaders: Array<Record<string, string>> = []
      const http = Bun.serve({
        port: 0,
        fetch(request, server) {
          requestHeaders.push(Object.fromEntries(request.headers.entries()))
          if (server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": "mcp" } })) return
          return new Response("upgrade required", { status: 426 })
        },
        websocket: {
          message(socket, data) {
            const message = JSON.parse(String(data)) as {
              id?: string | number
              method?: string
              params?: { protocolVersion?: string }
            }
            if (message.id === undefined) return
            const result =
              message.method === "initialize"
                ? {
                    protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "mcp-websocket-lifecycle", version: "1.0.0" },
                  }
                : message.method === "tools/list"
                  ? { tools: [] }
                  : {}
            socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
          },
        },
      })
      const url = new URL(http.url)
      url.protocol = "ws:"
      return { requestHeaders, url: url.toString(), close: () => http.stop(true) }
    }),
    (server) => Effect.sync(server.close),
  )
}

function statusName(status: Record<string, MCPNS.Status> | MCPNS.Status, server: string) {
  if ("status" in status) return status.status
  return status[server]?.status
}

it.instance("inspection uses cached tool definitions and disabling removes callable tools", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.tools = [{
      name: "search_cf", description: "Search problems",
      inputSchema: { type: "object", properties: { rating: { type: "integer" } }, required: ["rating"] },
      annotations: { readOnlyHint: true },
    }]
    const mcp = yield* MCP.Service
    yield* mcp.add("algo-searcher", { type: "remote", url: server.url, oauth: false })
    const requests = server.state.requests.length
    const first = (yield* mcp.inspect())["algo-searcher"]!
    expect(first.status).toBe("connected")
    expect(first.scope).toBe("dynamic")
    expect(first.capabilities).toContain("tools")
    expect(first.tools).toHaveLength(1)
    expect(first.tools[0]).toMatchObject({ name: "search_cf", description: "Search problems", inputSchema: { required: ["rating"] }, annotations: { readOnlyHint: true } })
    expect((yield* mcp.tools())[first.tools[0]!.fullName]).toBeDefined()
    yield* mcp.inspect()
    expect(server.state.requests.length).toBe(requests)
    yield* mcp.setEnabled("algo-searcher", false)
    expect((yield* mcp.inspect())["algo-searcher"]!.tools).toEqual([])
    expect(yield* mcp.tools()).toEqual({})
    yield* Effect.promise(server.restart)
    yield* mcp.setEnabled("algo-searcher", true)
    expect((yield* mcp.inspect())["algo-searcher"]!.tools).toHaveLength(1)
  }),
  {},
  { timeout: 30000 },
)

const remote = (url: string, timeout?: number) => ({ type: "remote" as const, url, oauth: false as const, timeout })

for (const action of ["disconnect", "disable", "replace"] as const) {
  it.instance(`${action} wins over an earlier pending MCP connection`, () =>
    Effect.gen(function* () {
      const server = yield* lifecycleServer()
      const gate = Promise.withResolvers<void>()
      server.state.toolListGate = gate.promise
      const mcp = yield* MCP.Service
      yield* mcp.status()
      const pending = yield* mcp.add("pending", remote(server.url)).pipe(Effect.forkScoped)
      yield* pollWithTimeout(
        Effect.sync(() => (server.state.toolListRequests > 0 ? true : undefined)),
        "connection did not reach tools/list",
      )
      if (action === "disconnect") yield* mcp.disconnect("pending")
      if (action === "disable") yield* mcp.setEnabled("pending", false)
      if (action === "replace") yield* mcp.add("pending", { ...remote(server.url), enabled: false })
      gate.resolve()
      yield* Fiber.join(pending)
      expect((yield* mcp.status()).pending?.status).toBe("disabled")
      expect((yield* mcp.clients()).pending).toBeUndefined()
      expect(yield* mcp.tools()).toEqual({})
    }),
  )
}

for (const outcome of ["connected", "failed"] as const) {
  it.instance(`newer MCP configuration wins when the older connection finishes last as ${outcome}`, () =>
    Effect.gen(function* () {
      const older = yield* lifecycleServer()
      const newer = yield* lifecycleServer()
      older.state.tools[0]!.name = "older"
      if (outcome === "failed") older.state.listToolsError = "late failure"
      newer.state.tools[0]!.name = "newer"
      const gate = Promise.withResolvers<void>()
      older.state.toolListGate = gate.promise
      const mcp = yield* MCP.Service
      yield* mcp.status()
      const pending = yield* mcp.add("race", remote(older.url)).pipe(Effect.forkScoped)
      yield* pollWithTimeout(
        Effect.sync(() => (older.state.toolListRequests > 0 ? true : undefined)),
        "older connection did not reach tools/list",
      )
      yield* mcp.add("race", remote(newer.url))
      gate.resolve()
      yield* Fiber.join(pending)
      expect(Object.keys(yield* mcp.tools())).toEqual(["race_newer"])
      expect(JSON.stringify(yield* mcp.callTool("ses_race", "race_newer", {}))).toContain("called:")
    }),
  )
}

for (const parentID of [undefined, "ses_definition_parent"]) {
  it.instance(`unchanged session MCP definition retries a failed connection for ${parentID ? "child" : "root"}`, () =>
    Effect.gen(function* () {
      const server = yield* lifecycleServer()
      const healthy = yield* lifecycleServer()
      server.state.listToolsError = "temporary catalog failure"
      const mcp = yield* MCP.Service
      const config = { probe: remote(server.url), healthy: remote(healthy.url) }
      const definition = { source: "inline" as const, parentID }
      expect((yield* mcp.configureSession("ses_retry_definition", config, true, definition)).probe?.status).toBe(
        "failed",
      )
      const connected = (yield* mcp.clients("ses_retry_definition")).healthy
      server.state.listToolsError = undefined
      yield* Effect.promise(server.restart)
      expect((yield* mcp.configureSession("ses_retry_definition", config, true, definition)).probe?.status).toBe(
        "connected",
      )
      expect(Object.keys(yield* mcp.tools("ses_retry_definition")).sort()).toEqual([
        "healthy_test_tool",
        "probe_test_tool",
      ])
      expect((yield* mcp.clients("ses_retry_definition")).healthy).toBe(connected)
    }),
  )
}

for (const capturedFrom of ["parent", "child"]) {
  it.instance(`cached ${capturedFrom} MCP tool cannot bypass a later child disable`, () =>
    Effect.gen(function* () {
      const server = yield* lifecycleServer()
      const mcp = yield* MCP.Service
      const config = remote(server.url)
      yield* mcp.configureSession("ses_cached_parent", { probe: config }, true)
      yield* mcp.configureSession("ses_cached_child", {}, false, { parentID: "ses_cached_parent", source: "inline" })
      const tool = Object.values(yield* mcp.tools(`ses_cached_${capturedFrom}`))[0]!
      yield* mcp.configureSession("ses_cached_child", { probe: { ...config, enabled: false } }, false, {
        parentID: "ses_cached_parent",
        source: "inline",
      })
      const requests = server.state.requests.length
      const result = yield* Effect.tryPromise({
        try: () => tool.invoke!({}, SessionID.make("ses_cached_child")),
        catch: (error) => error,
      }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(server.state.requests.length).toBe(requests)
      expect(JSON.stringify(yield* mcp.callTool("ses_cached_parent", "probe_test_tool", {}))).toContain("called:")
    }),
  )
}

it.instance("MCP policy updates block connected prompts and resources at the request boundary", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.prompts = [{ name: "prompt" }]
    server.state.resources = [{ name: "resource", uri: "test://resource" }]
    server.state.resourceTemplates = [{ name: "template", uriTemplate: "test://{id}" }]
    const mcp = yield* MCP.Service
    const config = yield* Config.Service
    yield* mcp.add("probe", remote(server.url))
    yield* config.update({ deniedMcpServers: [{ serverName: "probe" }] })
    yield* config.updatePermissionSource({ source: "localSettings", permission: {} })
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    const requests = server.state.requests.length
    const results = [
      yield* mcp.prompts(),
      yield* mcp.resources(),
      yield* mcp.resourceTemplates(),
      yield* mcp.getPrompt("probe", "prompt"),
      yield* mcp.readResource("probe", "test://resource"),
    ]
    expect(results).toEqual([{}, {}, {}, undefined, undefined])
    expect(server.state.requests.length).toBe(requests)
    yield* config.update({ deniedMcpServers: [] })
    yield* config.updatePermissionSource({ source: "localSettings", permission: {} })
    expect(yield* mcp.getPrompt("probe", "prompt")).toBeDefined()
    expect(yield* mcp.readResource("probe", "test://resource")).toBeDefined()
  }),
)

for (const name of ["constructor", "__proto__"]) {
  it.instance(`MCP literal names do not resolve unregistered servers or tools: ${name}`, () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      expect(yield* mcp.connect(name).pipe(Effect.flip)).toBeInstanceOf(MCP.NotFoundError)
      expect(yield* mcp.callTool("ses_literal", name, {}).pipe(Effect.flip)).toBeInstanceOf(MCP.ToolNotFoundError)
    }),
  )

  it.instance(`MCP literal server names complete a real connection lifecycle: ${name}`, () =>
    Effect.gen(function* () {
      const server = yield* lifecycleServer()
      const mcp = yield* MCP.Service
      yield* mcp.add(name, remote(server.url))
      expect(Object.hasOwn(yield* mcp.clients(), name)).toBe(true)
      expect((yield* mcp.inspect())[name].status).toBe("connected")
      expect(JSON.stringify(yield* mcp.callTool("ses_literal", `mcp__${name}__test_tool`, {}))).toContain("called:")
      yield* mcp.disconnect(name)
      expect(Object.hasOwn(yield* mcp.clients(), name)).toBe(false)
      expect((yield* mcp.status())[name].status).toBe("disabled")
    }),
  )
}

for (const replacement of ["disabled", "failed"] as const) {
  it.instance(`session MCP replacement retires the previous connection when ${replacement}`, () =>
    Effect.gen(function* () {
      const server = yield* lifecycleServer()
      const mcp = yield* MCP.Service
      const config = { probe: remote(server.url) }
      yield* mcp.configureSession("ses_replacement", config, true)
      const tools = yield* mcp.tools("ses_replacement")
      const tool = Object.values(tools)[0]!
      expect(yield* mcp.readResource("probe", "test://resource", "ses_replacement")).toBeDefined()
      const statuses = yield* mcp.configureSession(
        "ses_replacement",
        {
          probe: replacement === "disabled" ? { ...config.probe, enabled: false } : remote("invalid-url"),
        },
        true,
        { source: "inline" },
      )
      expect(statuses.probe.status).toBe(replacement)
      expect(Object.keys(yield* mcp.clients("ses_replacement"))).toEqual([])
      expect(yield* mcp.readResource("probe", "test://resource", "ses_replacement")).toBeUndefined()
      yield* Effect.promise(async () => {
        await expect(tool.invoke!({}, SessionID.make("ses_replacement"))).rejects.toThrow("disconnected")
      })
    }),
  )
}

it.instance("disabled child MCP overlay does not read its inherited connection", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    const config = remote(server.url)
    yield* mcp.configureSession("ses_overlay_parent", { probe: config }, true)
    yield* mcp.configureSession("ses_overlay_child", { probe: { ...config, enabled: false } }, false, {
      parentID: "ses_overlay_parent",
      source: "inline",
    })
    expect(yield* mcp.readResource("probe", "test://resource", "ses_overlay_child")).toBeUndefined()
    expect(yield* mcp.getPrompt("probe", "prompt", undefined, "ses_overlay_child")).toBeUndefined()
    expect(yield* mcp.readResource("probe", "test://resource", "ses_overlay_parent")).toBeDefined()
  }),
)

it.instance("advertises and lists the instance directory as its root", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ requestRoots: true })
    const mcp = yield* MCP.Service
    const test = yield* TestInstance
    yield* mcp.add("roots", remote(server.url))

    const roots = yield* pollWithTimeout(
      Effect.sync(() => server.state.roots),
      "server did not receive roots",
    )
    expect(roots).toEqual([{ uri: pathToFileURL(test.directory).href }])
  }),
)

it.instance(
  "local mcp cwd resolves relative paths against instance directory",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const test = yield* TestInstance
      yield* mcp.add("rel-cwd", {
        type: "local",
        command: [process.execPath, stdioFixture],
        cwd: "plugins/sub",
      })

      expect((yield* mcp.tools())["rel-cwd_current_directory"]?.def.description).toBe(
        path.resolve(test.directory, "plugins/sub"),
      )
    }),
  { init: (directory) => Effect.promise(() => Bun.$`mkdir -p ${path.join(directory, "plugins/sub")}`.quiet()) },
)

it.instance("tools() reuses cached definitions until a protocol notification", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("cache-server", remote(server.url))
    server.state.tools = [{ name: "next_tool", inputSchema: { type: "object", properties: {} } }]

    expect(Object.keys(yield* mcp.tools())).toEqual(["cache-server_test_tool"])
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const keys = Object.keys(yield* mcp.tools())
        return keys.includes("cache-server_next_tool") ? keys : undefined
      }),
      "tool cache did not refresh",
    )
    expect(Object.keys(yield* mcp.tools())).toEqual(["cache-server_next_tool"])
  }),
)

it.instance("instructions() returns non-empty connected server instructions with tool names", () =>
  Effect.gen(function* () {
    const guide = yield* lifecycleServer({ instructions: "Use lookup before mutate." })
    const blank = yield* lifecycleServer({ instructions: "   " })
    const mcp = yield* MCP.Service
    yield* mcp.add("guide-server", remote(guide.url))
    yield* mcp.add("blank-server", remote(blank.url))

    expect(yield* mcp.instructions()).toEqual([
      { name: "guide-server", instructions: "Use lookup before mutate.", tools: ["guide-server_test_tool"] },
    ])
    yield* mcp.disconnect("guide-server")
    expect(yield* mcp.instructions()).toEqual([])
  }),
)

it.instance("merges headersHelper output over static headers with Claude server context", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("dynamic-headers", {
      type: "remote",
      url: server.url,
      oauth: false,
      headers: { "x-header-source": "static", "x-static": "kept" },
      headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(headersHelperFixture)}`,
    })

    expect(server.state.requestHeaders.length).toBeGreaterThan(0)
    expect(server.state.requestHeaders.every((headers) => headers["x-static"] === "kept")).toBe(true)
    expect(server.state.requestHeaders.every((headers) => headers["x-header-source"] === "dynamic")).toBe(true)
    expect(server.state.requestHeaders.every((headers) => headers["x-helper-server"] === "dynamic-headers")).toBe(true)
    expect(server.state.requestHeaders.every((headers) => headers["x-helper-url"] === server.url)).toBe(true)
  }),
)

it.instance("continues with static headers when headersHelper output is invalid", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("invalid-headers", {
      type: "remote",
      url: server.url,
      oauth: false,
      headers: { "x-static": "kept" },
      headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(headersHelperFixture)}`,
    })

    expect(statusName(yield* mcp.status(), "invalid-headers")).toBe("connected")
    expect(server.state.requestHeaders.every((headers) => headers["x-static"] === "kept")).toBe(true)
  }),
)

it.instance("connects Claude ws MCP servers with static and dynamic headers", () =>
  Effect.gen(function* () {
    const server = yield* websocketLifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("websocket-headers", {
      type: "websocket",
      url: server.url,
      headers: { "x-static": "kept", "x-header-source": "static" },
      headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(headersHelperFixture)}`,
    })

    expect(statusName(yield* mcp.status(), "websocket-headers")).toBe("connected")
    expect(server.requestHeaders).toHaveLength(1)
    expect(server.requestHeaders[0]).toMatchObject({
      "x-static": "kept",
      "x-header-source": "dynamic",
      "x-helper-server": "websocket-headers",
      "x-helper-url": server.url,
    })
  }),
)

it.instance("session MCP configuration overlays base servers without leaking across sessions", () =>
  Effect.gen(function* () {
    const base = yield* lifecycleServer({ capabilities: { tools: {} } })
    const dynamic = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("base", remote(base.url))

    expect(yield* mcp.configureSession("ses_dynamic", { dynamic: remote(dynamic.url) }, false)).toMatchObject({
      base: { status: "connected" },
      dynamic: { status: "connected" },
    })
    expect(Object.keys(yield* mcp.tools("ses_dynamic"))).toEqual(["base_test_tool", "dynamic_test_tool"])
    expect(Object.keys(yield* mcp.tools("ses_other"))).toEqual(["base_test_tool"])

    expect(yield* mcp.configureSession("ses_strict", {}, true)).toEqual({})
    expect(yield* mcp.tools("ses_strict")).toEqual({})
    expect(Object.keys(yield* mcp.tools())).toEqual(["base_test_tool"])

    yield* mcp.releaseSession("ses_dynamic")
    expect(Object.keys(yield* mcp.tools("ses_dynamic"))).toEqual(["base_test_tool"])
  }),
)

it.instance("MCP instructions adapter reuses connected instance state without opening new connections", () =>
  Effect.gen(function* () {
    const guide = yield* lifecycleServer({ instructions: "Use lookup before mutate." })
    const blank = yield* lifecycleServer({ instructions: "   " })
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("guide-server", remote(guide.url))
    yield* mcp.add("blank-server", remote(blank.url))
    const requests = [guide.state.requests.length, blank.state.requests.length]
    const location = Layer.succeed(
      Location.Service,
      Location.Service.of({
        directory: AbsolutePath.make(test.directory),
        project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
      }),
    )
    const list = MCPInstructions.Service.use((service) => service.list()).pipe(
      Effect.provide(
        AppNodeBuilder.build(MCPInstructionsAdapter.node({ mcp, instances }), [[Location.node, location]]),
      ),
    )

    expect(yield* list).toEqual([
      { name: "guide-server", instructions: "Use lookup before mutate." },
      { name: "blank-server", instructions: undefined },
    ])
    expect([guide.state.requests.length, blank.state.requests.length]).toEqual(requests)

    yield* mcp.disconnect("guide-server")
    expect(yield* list).toEqual([{ name: "blank-server", instructions: undefined }])
  }),
)

it.instance("MCP resource adapter lists and reads connected instance resources", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { resources: {} } })
    server.state.resources = [{ name: "Guide", uri: "docs://guide", description: "Project guide" }]
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("docs", remote(server.url))
    const location = Layer.succeed(
      Location.Service,
      Location.Service.of({
        directory: AbsolutePath.make(test.directory),
        project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
      }),
    )
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.resourceNode({ mcp, instances }), [
      [Location.node, location],
    ])

    expect(yield* MCPResource.Service.use((service) => service.list()).pipe(Effect.provide(layer))).toEqual([
      {
        server: "docs",
        uri: "docs://guide",
        name: "Guide",
        description: "Project guide",
      },
    ])
    expect(
      yield* MCPResource.Service.use((service) => service.read("docs", "docs://guide")).pipe(Effect.provide(layer)),
    ).toEqual({ contents: [{ uri: "docs://guide", text: "resource result" }] })
  }),
)

it.instance("MCP tools adapter preserves definitions, permissions, execution, caching, and disconnects", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.tools = [
      {
        name: "lookup",
        description: "Look up a value",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    ]
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("catalog", remote(server.url))
    const requests: PermissionV2.AssertInput[] = []
    const location = Layer.succeed(
      Location.Service,
      Location.Service.of({
        directory: AbsolutePath.make(test.directory),
        project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
      }),
    )
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [Location.node, location],
      [
        PermissionV2.node,
        Layer.mock(PermissionV2.Service, {
          assert: (input) => Effect.sync(() => requests.push(input)),
        }),
      ],
    ])
    const program = Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const first = yield* service.list()
      const second = yield* service.list()
      const tool = first.get("catalog_lookup") ?? (yield* Effect.die("missing catalog_lookup"))
      expect(second.get("catalog_lookup")).toBe(tool)
      expect(CoreTool.definition("catalog_lookup", tool)).toMatchObject({
        name: "catalog_lookup",
        description: "Look up a value",
        deferLoading: true,
        isMcp: true,
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
      })
      const output = yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-mcp", name: "catalog_lookup", input: { query: "needle" } },
        {
          sessionID: SessionV2.ID.make("ses_mcp_adapter"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_adapter"),
          toolCallID: "call-mcp",
        },
      )
      expect(output.content).toEqual([{ type: "text", text: 'called:{"query":"needle"}' }])
      expect(requests).toMatchObject([
        {
          action: "catalog_lookup",
          resources: ["*"],
          save: ["*"],
          metadata: { args: { query: "needle" } },
          source: { type: "tool", messageID: "msg_mcp_adapter", callID: "call-mcp" },
        },
      ])
      yield* mcp.disconnect("catalog")
      expect(yield* service.list()).toEqual(new Map())
    })
    yield* program.pipe(Effect.provide(layer))
  }),
)

it.instance("MCP collision aliases restrict V2 calls without granting their current key", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("alias", remote(server.url))
    const original = (yield* mcp.tools()).alias_test_tool!
    for (const denied of ["old_ambiguous", "stable_tool"]) {
      const asked: string[] = []
      const calls: string[] = []
      const layer = AppNodeBuilder.build(
        MCPInstructionsAdapter.toolsNode({
          instances,
          mcp: {
            ...mcp,
            tools: () =>
              Effect.succeed({
                stable_tool: {
                  ...original,
                  permissionAliases: ["old_ambiguous"],
                  invoke: async (...args) => {
                    calls.push("actual")
                    return original.invoke!(...args)
                  },
                },
              }),
          },
        }),
        [
          [
            Location.node,
            Layer.succeed(
              Location.Service,
              Location.Service.of({
                directory: AbsolutePath.make(test.directory),
                project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
              }),
            ),
          ],
          [
            PermissionV2.node,
            Layer.mock(PermissionV2.Service, {
              assert: (request) => {
                asked.push(request.action)
                expect(request.denyAliases).toEqual(["old_ambiguous"])
                return request.action === denied || request.denyAliases?.includes(denied)
                  ? Effect.fail(
                      new PermissionV2.BlockedError({ rules: [{ action: denied, resource: "*", effect: "deny" }] }),
                    )
                  : Effect.void
              },
            }),
          ],
          [Hook.node, Layer.mock(Hook.Service, { hasStop: false })],
          [QuestionV2.node, Layer.mock(QuestionV2.Service, { ask: () => Effect.succeed([["unused"]]) })],
        ],
      )
      yield* Effect.gen(function* () {
        const tools = yield* MCPTools.Service
        const tool = (yield* tools.list(SessionV2.ID.make("ses_alias"))).get("stable_tool")!
        const result = yield* CoreTool.settle(
          tool,
          { type: "tool-call", id: "call_alias", name: "stable_tool", input: {} },
          {
            sessionID: SessionV2.ID.make("ses_alias"),
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.make("msg_alias"),
            toolCallID: "call_alias",
          },
        ).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
      }).pipe(Effect.provide(layer))
      expect(asked).toEqual(["stable_tool"])
      expect(calls).toEqual([])
    }
  }),
)

it.instance("routes MCP elicitation through Question and Claude ElicitationResult hooks", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.elicitation = {
      mode: "form",
      message: "Enter the authorization code",
      requestedSchema: {
        type: "object",
        properties: { code: { type: "string", description: "Authorization code" } },
        required: ["code"],
      },
    }
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("elicit", remote(server.url))
    const hookEvents: string[] = []
    const questions: ReadonlyArray<QuestionV2.Info>[] = []
    const location = Layer.succeed(
      Location.Service,
      Location.Service.of({
        directory: AbsolutePath.make(test.directory),
        project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
      }),
    )
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [Location.node, location],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: (input) =>
            Effect.sync(() => {
              questions.push(input.questions)
              return [["user-code"]]
            }),
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: (input) =>
            Effect.sync(() => {
              hookEvents.push(`${input.serverName}:request`)
              return { executions: [], blockingErrors: [] }
            }),
          elicitationResult: (input) =>
            Effect.sync(() => {
              hookEvents.push(`${input.serverName}:${input.action}`)
              return {
                executions: [],
                blockingErrors: [],
                response: { action: "accept", content: { code: "hooked" } },
              }
            }),
          notification: (input) =>
            Effect.sync(() => {
              hookEvents.push(input.notificationType)
              return {
                executions: [],
                blockingErrors: [],
                preventContinuation: false,
                additionalContexts: [],
              }
            }),
        }),
      ],
    ])
    const program = Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_elicitation"))).get("elicit_test_tool") ??
        (yield* Effect.die("missing elicit_test_tool"))
      yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-elicit", name: "elicit_test_tool", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_elicitation"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_elicitation"),
          toolCallID: "call-elicit",
        },
      )
      expect(questions.at(0)).toMatchObject([
        { header: "code", question: "Authorization code", options: [], custom: true },
      ])
      yield* pollWithTimeout(
        Effect.sync(() => (hookEvents.includes("elicitation_response") ? true : undefined)),
        "elicitation response notification hook was not fired",
      )
      expect(server.state.elicitationResult).toEqual({ action: "accept", content: { code: "hooked" } })
      expect(hookEvents).toEqual(["elicit:request", "elicit:accept", "elicitation_response"])
    })
    yield* program.pipe(Effect.provide(layer))
  }),
)

it.instance("lets a Claude Elicitation hook answer without opening Question", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.elicitation = {
      mode: "form",
      message: "Enter a code",
      requestedSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    }
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("hook-answer", remote(server.url))
    let questions = 0
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: () =>
            Effect.sync(() => {
              questions++
              return [["should-not-open"]]
            }),
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () =>
            Effect.succeed({
              executions: [],
              blockingErrors: [],
              response: { action: "accept", content: { code: "from-hook" } },
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_hook_answer"))).get("hook-answer_test_tool") ??
        (yield* Effect.die("missing hook-answer_test_tool"))
      yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-hook-answer", name: "hook-answer_test_tool", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_hook_answer"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_hook_answer"),
          toolCallID: "call-hook-answer",
        },
      )
      expect(questions).toBe(0)
      expect(server.state.elicitationResult).toEqual({ action: "accept", content: { code: "from-hook" } })
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("turns a blocking Claude Elicitation hook into decline", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.elicitation = {
      mode: "form",
      message: "Enter a code",
      requestedSchema: {
        type: "object",
        properties: { code: { type: "string" } },
      },
    }
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("hook-block", remote(server.url))
    let questions = 0
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: () =>
            Effect.sync(() => {
              questions++
              return [["should-not-open"]]
            }),
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () =>
            Effect.succeed({
              executions: [],
              blockingErrors: ["blocked"],
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_hook_block"))).get("hook-block_test_tool") ??
        (yield* Effect.die("missing hook-block_test_tool"))
      yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-hook-block", name: "hook-block_test_tool", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_hook_block"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_hook_block"),
          toolCallID: "call-hook-block",
        },
      )
      expect(questions).toBe(0)
      expect(server.state.elicitationResult).toEqual({ action: "decline" })
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("preserves Claude elicitation defaults, primitive types, enums, and multiselect values", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.elicitation = {
      mode: "form",
      message: "Configure the tool",
      requestedSchema: {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 1, maximum: 10 },
          enabled: { type: "boolean" },
          color: {
            type: "string",
            oneOf: [
              { const: "red", title: "Red" },
              { const: "blue", title: "Blue" },
            ],
          },
          tags: {
            type: "array",
            items: {
              anyOf: [
                { const: "a", title: "Alpha" },
                { const: "b", title: "Beta" },
              ],
            },
            minItems: 2,
          },
          note: { type: "string", default: "fallback" },
        },
        required: ["count", "enabled", "color", "tags"],
      },
    }
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("typed-elicit", remote(server.url))
    const questions: ReadonlyArray<QuestionV2.Info>[] = []
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: (input) =>
            Effect.sync(() => {
              questions.push(input.questions)
              return [["7"], ["No"], ["Blue"], ["Alpha", "Beta"], []]
            }),
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () => Effect.succeed({ executions: [], blockingErrors: [] }),
          elicitationResult: () => Effect.succeed({ executions: [], blockingErrors: [] }),
          notification: () =>
            Effect.succeed({
              executions: [],
              blockingErrors: [],
              preventContinuation: false,
              additionalContexts: [],
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_typed_elicit"))).get("typed-elicit_test_tool") ??
        (yield* Effect.die("missing typed-elicit_test_tool"))
      yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-typed-elicit", name: "typed-elicit_test_tool", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_typed_elicit"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_typed_elicit"),
          toolCallID: "call-typed-elicit",
        },
      )
      expect(questions.at(0)?.[1]).toMatchObject({
        header: "enabled",
        options: [
          { label: "Yes", description: "true" },
          { label: "No", description: "false" },
        ],
        custom: false,
      })
      expect(questions.at(0)?.[2]).toMatchObject({
        header: "color",
        options: [
          { label: "Red", description: "red" },
          { label: "Blue", description: "blue" },
        ],
      })
      expect(questions.at(0)?.[3]).toMatchObject({ header: "tags", multiple: true, custom: false })
      expect(server.state.elicitationResult).toEqual({
        action: "accept",
        content: { count: 7, enabled: false, color: "blue", tags: ["a", "b"], note: "fallback" },
      })
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("runs Claude ElicitationResult and notification hooks when the user cancels", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.elicitation = {
      mode: "form",
      message: "Enter a code",
      requestedSchema: {
        type: "object",
        properties: { code: { type: "string" } },
      },
    }
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    yield* mcp.add("cancel-elicit", remote(server.url))
    const events: string[] = []
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [QuestionV2.node, Layer.mock(QuestionV2.Service, { ask: () => Effect.fail(new QuestionV2.RejectedError()) })],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () => Effect.succeed({ executions: [], blockingErrors: [] }),
          elicitationResult: (input) =>
            Effect.sync(() => {
              events.push(`result:${input.action}`)
              return { executions: [], blockingErrors: [] }
            }),
          notification: (input) =>
            Effect.sync(() => {
              events.push(input.notificationType)
              return {
                executions: [],
                blockingErrors: [],
                preventContinuation: false,
                additionalContexts: [],
              }
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_cancel_elicit"))).get("cancel-elicit_test_tool") ??
        (yield* Effect.die("missing cancel-elicit_test_tool"))
      yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-cancel-elicit", name: "cancel-elicit_test_tool", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_cancel_elicit"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_cancel_elicit"),
          toolCallID: "call-cancel-elicit",
        },
      )
      yield* pollWithTimeout(
        Effect.sync(() => (events.includes("elicitation_response") ? true : undefined)),
        "cancel notification hook was not fired",
      )
      expect(server.state.elicitationResult).toEqual({ action: "cancel" })
      expect(events).toEqual(["result:cancel", "elicitation_response"])
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("keeps an open elicitation in the foreground and cancels it with the tool", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS
      process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "1000"
      return previous
    }),
    () => Effect.gen(function* () {
      const server = yield* lifecycleServer({ capabilities: { tools: {} } })
      server.state.elicitation = { mode: "form", message: "Enter a code", requestedSchema: { type: "object", properties: { code: { type: "string" } } } }
      const mcp = yield* MCP.Service
      const instances = yield* InstanceStore.Service
      const test = yield* TestInstance
      yield* mcp.add("pending-elicit", remote(server.url))
      const opened = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<void>()
      const layer = AppNodeBuilder.build(LayerNode.group([MCPInstructionsAdapter.toolsNode({ mcp, instances }), BackgroundJob.node]), [
        [Location.node, Layer.succeed(Location.Service, Location.Service.of({ directory: AbsolutePath.make(test.directory), project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) } }))],
        [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
        [QuestionV2.node, Layer.mock(QuestionV2.Service, { ask: () => Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Deferred.succeed(closed, undefined))) })],
        [Hook.node, Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () => Effect.succeed({ executions: [], blockingErrors: [] }),
          elicitationResult: () => Effect.succeed({ executions: [], blockingErrors: [] }),
          notification: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
        })],
      ])
      yield* Effect.gen(function* () {
        const service = yield* MCPTools.Service
        const jobs = yield* BackgroundJob.Service
        const sessionID = SessionV2.ID.make("ses_mcp_pending_elicit")
        const tool = (yield* service.list(sessionID)).get("pending-elicit_test_tool")!
        const fiber = yield* CoreTool.settle(tool, { type: "tool-call", id: "call-pending", name: "pending-elicit_test_tool", input: {} }, {
          sessionID, agent: AgentV2.ID.make("build"), assistantMessageID: SessionMessage.ID.make("msg_mcp_pending_elicit"), toolCallID: "call-pending",
          isMainConversation: true, onBackgroundTask: () => Effect.void,
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(opened)
        yield* Effect.sleep(1100)
        expect(yield* jobs.list()).toMatchObject([{ status: "running", metadata: { background: false } }])
        yield* Fiber.interrupt(fiber)
        yield* Deferred.await(closed)
        expect(yield* jobs.list()).toHaveLength(0)
        yield* pollWithTimeout(Effect.sync(() => server.state.elicitationResult?.action === "cancel" ? true : undefined), "MCP server did not receive the cancelled elicitation")
        server.state.elicitation = undefined
        server.state.toolCallDelay = 1500
        const notified = yield* Deferred.make<BackgroundJob.Info>()
        const result = yield* CoreTool.settle(tool, { type: "tool-call", id: "call-background-result", name: "pending-elicit_test_tool", input: {} }, {
          sessionID, agent: AgentV2.ID.make("build"), assistantMessageID: SessionMessage.ID.make("msg_mcp_pending_elicit"), toolCallID: "call-background-result",
          isMainConversation: true, onBackgroundTask: (info) => Deferred.succeed(notified, info).pipe(Effect.asVoid),
        })
        const id = (result.structured as { task_id: string }).task_id
        expect(id).toEqual(expect.any(String))
        const completed = yield* jobs.wait({ id, timeout: 10_000 })
        expect(completed.info?.status).toBe("completed")
        const notification = yield* Deferred.await(notified)
        const outputFile = notification.metadata?.outputFile
        expect(outputFile).toEqual(expect.any(String))
        expect(completed.info?.metadata?.outputFile).toBe(outputFile)
        expect(JSON.stringify(result.content)).toContain("Read the result from")
        expect(JSON.stringify(result.content)).not.toContain("TaskOutput")
        expect(yield* Effect.promise(() => Bun.file(String(outputFile)).json())).toMatchObject({ content: [{ type: "text", text: "called:{}" }] })
      }).pipe(Effect.provide(layer))
    }),
    (previous) => Effect.sync(() => {
      if (previous === undefined) delete process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS
      else process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = previous
    }),
  ),
)

it.instance("returns cancel when an MCP elicitation request is aborted", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    const readyFile = path.join(test.directory, "abort-elicitation-ready")
    const cancelledFile = path.join(test.directory, "abort-elicitation-cancelled")
    const added = yield* mcp.add("abort-elicit", {
      type: "local",
      command: [process.execPath, stdioFixture, "--elicit-abort"],
      environment: {
        MCP_ELICITATION_READY_FILE: readyFile,
        MCP_ELICITATION_CANCELLED_FILE: cancelledFile,
      },
    })
    expect(statusName(added.status, "abort-elicit")).toBe("connected")
    const actions: ElicitResult["action"][] = []
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: () => Effect.never,
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () =>
            Effect.promise(() => Bun.write(readyFile, "ready")).pipe(Effect.as({ executions: [], blockingErrors: [] })),
          elicitationResult: (input) =>
            Effect.promise(async () => {
              await Bun.write(cancelledFile, input.action)
              actions.push(input.action)
              return { executions: [], blockingErrors: [] }
            }),
          notification: () =>
            Effect.succeed({
              executions: [],
              blockingErrors: [],
              preventContinuation: false,
              additionalContexts: [],
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const tool =
        (yield* service.list(SessionV2.ID.make("ses_mcp_abort_elicit"))).get("abort-elicit_elicit_abort") ??
        (yield* Effect.die("missing abort-elicit_elicit_abort"))
      yield* Effect.exit(
        CoreTool.settle(
          tool,
          { type: "tool-call", id: "call-abort-elicit", name: "abort-elicit_elicit_abort", input: {} },
          {
            sessionID: SessionV2.ID.make("ses_mcp_abort_elicit"),
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.make("msg_mcp_abort_elicit"),
            toolCallID: "call-abort-elicit",
          },
        ),
      )
      yield* pollWithTimeout(
        Effect.sync(() => (actions.includes("cancel") ? true : undefined)),
        "aborted elicitation did not run ElicitationResult with cancel",
      )
      expect(actions).toContain("cancel")
      expect(yield* Effect.promise(() => Bun.file(cancelledFile).text())).toBe("cancel")
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("accepts an early MCP URL completion notification and runs Claude hooks", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const test = yield* TestInstance
    const readyFile = path.join(test.directory, "elicitation-ready")
    const added = yield* mcp.add("url-elicit", {
      type: "local",
      command: [process.execPath, stdioFixture, "--elicit-url"],
      environment: { MCP_ELICITATION_READY_FILE: readyFile },
    })
    expect(statusName(added.status, "url-elicit")).toBe("connected")
    let questions = 0
    const events: string[] = []
    const completionObserved = yield* Deferred.make<void>()
    const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp, instances }), [
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(test.directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(test.directory) },
          }),
        ),
      ],
      [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
      [
        QuestionV2.node,
        Layer.mock(QuestionV2.Service, {
          ask: () => {
            questions++
            if (questions === 1) return Effect.succeed([["Open/continue"]])
            return Deferred.await(completionObserved).pipe(Effect.as([["Skip confirmation"]]))
          },
        }),
      ],
      [
        Hook.node,
        Layer.mock(Hook.Service, {
          hasStop: false,
          elicitation: () =>
            Effect.promise(() => Bun.write(readyFile, "ready")).pipe(Effect.as({ executions: [], blockingErrors: [] })),
          elicitationResult: (input) =>
            Effect.sync(() => {
              events.push(`result:${input.action}`)
              return { executions: [], blockingErrors: [] }
            }),
          notification: (input) =>
            Effect.gen(function* () {
              events.push(input.notificationType)
              if (input.notificationType === "elicitation_complete")
                yield* Deferred.succeed(completionObserved, undefined)
              return {
                executions: [],
                blockingErrors: [],
                preventContinuation: false,
                additionalContexts: [],
              }
            }),
        }),
      ],
    ])
    yield* Effect.gen(function* () {
      const service = yield* MCPTools.Service
      const available = yield* service.list(SessionV2.ID.make("ses_mcp_url_elicit"))
      const tool =
        available.get("url-elicit_elicit_url") ??
        (yield* Effect.die(`missing url-elicit_elicit_url; available: ${Array.from(available.keys()).join(", ")}`))
      const output = yield* CoreTool.settle(
        tool,
        { type: "tool-call", id: "call-url-elicit", name: "url-elicit_elicit_url", input: {} },
        {
          sessionID: SessionV2.ID.make("ses_mcp_url_elicit"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_mcp_url_elicit"),
          toolCallID: "call-url-elicit",
        },
      )
      yield* pollWithTimeout(
        Effect.sync(() => (events.includes("elicitation_response") ? true : undefined)),
        "URL elicitation response notification hook was not fired",
      )
      expect(questions).toBe(1)
      expect(output.content).toEqual([{ type: "text", text: '{"action":"accept"}' }])
      expect(events).toContain("elicitation_complete")
      expect(events).toContain("result:accept")
      expect(events).toContain("elicitation_response")
    }).pipe(Effect.provide(layer))
  }),
)

it.instance("follows cursors when listing tools, prompts, resources, and templates", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.toolPages = {
      initial: { items: [{ name: "tool-one", inputSchema: { type: "object" } }], nextCursor: "tools-2" },
      "tools-2": { items: [{ name: "tool-two", inputSchema: { type: "object" } }] },
    }
    server.state.promptPages = {
      initial: { items: [{ name: "prompt-one" }], nextCursor: "prompts-2" },
      "prompts-2": { items: [{ name: "prompt-two" }] },
    }
    server.state.resourcePages = {
      initial: { items: [{ name: "resource-one", uri: "test://one" }], nextCursor: "resources-2" },
      "resources-2": { items: [{ name: "resource-two", uri: "test://two" }] },
    }
    server.state.resourceTemplatePages = {
      initial: { items: [{ name: "template-one", uriTemplate: "test://one/{id}" }], nextCursor: "templates-2" },
      "templates-2": { items: [{ name: "template-two", uriTemplate: "test://two/{id}" }] },
    }
    const mcp = yield* MCP.Service
    yield* mcp.add("paged-server", remote(server.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["paged-server_tool-one", "paged-server_tool-two"])
    expect(Object.keys(yield* mcp.prompts())).toEqual(["paged-server:prompt-one", "paged-server:prompt-two"])
    expect(Object.keys(yield* mcp.resources())).toEqual(["paged-server:test://one", "paged-server:test://two"])
    expect(Object.keys(yield* mcp.resourceTemplates())).toEqual([
      "paged-server:test://one/{id}",
      "paged-server:test://two/{id}",
    ])
  }),
)

it.instance("accepts empty cursors and rejects repeated cursors", () =>
  Effect.gen(function* () {
    const empty = yield* lifecycleServer({ capabilities: { prompts: {} } })
    empty.state.promptPages = {
      initial: { items: [{ name: "prompt-one" }], nextCursor: "" },
      "": { items: [{ name: "prompt-two" }] },
    }
    const looping = yield* lifecycleServer({ capabilities: { tools: {} } })
    looping.state.toolPages = {
      initial: { items: [], nextCursor: "repeat" },
      repeat: { items: [], nextCursor: "repeat" },
    }
    const mcp = yield* MCP.Service
    yield* mcp.add("empty-cursor", remote(empty.url))
    const result = yield* mcp.add("looping-cursor", remote(looping.url))

    expect(Object.keys(yield* mcp.prompts())).toEqual(["empty-cursor:prompt-one", "empty-cursor:prompt-two"])
    expect(statusName(result.status, "looping-cursor")).toBe("failed")
  }),
)

it.instance("recovers a dropped remote connection but leaves an explicitly disabled server stopped", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("auto-reconnect", remote(server.url))
    const client = (yield* mcp.clients())["auto-reconnect"]!
    yield* Effect.promise(server.restart)
    yield* Effect.promise(() => client.close())
    yield* pollWithTimeout(mcp.status().pipe(Effect.map((status) => status["auto-reconnect"]?.status === "connected" ? true : undefined)), "remote connection was not restored")
    expect((yield* mcp.clients())["auto-reconnect"]).not.toBe(client)
    expect(Object.keys(yield* mcp.tools())).toContain("auto-reconnect_test_tool")
    yield* mcp.disconnect("auto-reconnect")
    yield* Effect.sleep(1100)
    expect((yield* mcp.status())["auto-reconnect"]?.status).toBe("disabled")
    expect((yield* mcp.clients())["auto-reconnect"]).toBeUndefined()
  }),
)

it.instance("disconnect removes protocol data and reconnect establishes a new session", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("reconnect-server", remote(server.url))
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("connected")

    yield* mcp.disconnect("reconnect-server")
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("disabled")
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    yield* pollWithTimeout(
      Effect.sync(() => (server.state.aborted > 0 ? server.state.aborted : undefined)),
      "disconnected HTTP session was not aborted",
    )

    yield* Effect.promise(server.restart)
    yield* mcp.connect("reconnect-server")
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("connected")
    expect(Object.keys(yield* mcp.tools())).toEqual(["reconnect-server_test_tool"])
  }),
)

it.instance("add() closes the old protocol session when replacing a server", () =>
  Effect.gen(function* () {
    const first = yield* lifecycleServer()
    const second = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("replace-server", remote(first.url))
    yield* mcp.add("replace-server", remote(second.url))

    yield* pollWithTimeout(
      Effect.sync(() => (first.state.aborted > 0 ? first.state.aborted : undefined)),
      "replaced HTTP session was not aborted",
    )
    expect(second.state.aborted).toBe(0)
    expect(Object.keys(yield* mcp.tools())).toEqual(["replace-server_test_tool"])
  }),
)

it.instance("one failed server does not affect another connected server", () =>
  Effect.gen(function* () {
    const good = yield* lifecycleServer()
    good.state.tools = [{ name: "good_tool", inputSchema: { type: "object" } }]
    const bad = yield* lifecycleServer()
    bad.state.listToolsError = "listTools failed"
    const mcp = yield* MCP.Service
    yield* mcp.add("good-server", remote(good.url))
    yield* mcp.add("bad-server", remote(bad.url))

    expect((yield* mcp.status())["good-server"]?.status).toBe("connected")
    expect((yield* mcp.status())["bad-server"]?.status).toBe("failed")
    expect(Object.keys(yield* mcp.tools())).toEqual(["good-server_good_tool"])
  }),
)

it.instance("falls back when output schema refs fail SDK tool discovery", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.tools = [
      {
        name: "render_screen",
        inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        outputSchema: { type: "object", properties: { screen: { $ref: "#/$defs/ScreenInstance" } } },
      },
    ]
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("schema-server", remote(server.url))

    expect(statusName(result.status, "schema-server")).toBe("connected")
    expect(Object.keys(yield* mcp.tools())).toEqual(["schema-server_render_screen"])
  }),
)

it.instance("does not fall back for protocol tool discovery errors", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.listToolsError = "transport closed"
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("broken-server", remote(server.url))

    expect(statusName(result.status, "broken-server")).toBe("failed")
  }),
)

it.instance("disabled server is marked disabled without opening a protocol session", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("disabled-server", { ...remote(server.url), enabled: false })

    expect((yield* mcp.status())["disabled-server"]?.status).toBe("disabled")
    expect(server.state.requests).toEqual([])
  }),
)

it.instance("returns prompts and URI-keyed resources from connected servers", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.prompts = [{ name: "my-prompt", description: "A test prompt" }]
    server.state.resources = [
      { name: "same-name", uri: "file:///test.txt" },
      { name: "same-name", uri: "ui://component-state" },
    ]
    const mcp = yield* MCP.Service
    yield* mcp.add("content-server", remote(server.url))

    expect(Object.keys(yield* mcp.prompts())).toEqual(["content-server:my-prompt"])
    expect(Object.keys(yield* mcp.resources())).toEqual([
      "content-server:file:///test.txt",
      "content-server:ui://component-state",
    ])
    yield* mcp.disconnect("content-server")
    expect(yield* mcp.prompts()).toEqual({})
  }),
)

it.instance("uses per-server timeouts for prompt and resource requests", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.requestDelay = 200
    const mcp = yield* MCP.Service
    yield* mcp.add("timeout-server", remote(server.url, 50))

    expect(yield* mcp.getPrompt("timeout-server", "test")).toBeUndefined()
    expect(yield* mcp.readResource("timeout-server", "test://resource")).toBeUndefined()
  }),
)

it.instance("connects resource-only, prompt-only, and tools-only servers", () =>
  Effect.gen(function* () {
    const resources = yield* lifecycleServer({ capabilities: { resources: {} } })
    resources.state.resources = [{ name: "docs", uri: "docs://readme" }]
    const prompts = yield* lifecycleServer({ capabilities: { prompts: {} } })
    prompts.state.prompts = [{ name: "review" }]
    const tools = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("resource-only", remote(resources.url))
    yield* mcp.add("prompt-only", remote(prompts.url))
    yield* mcp.add("tools-only", remote(tools.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["tools-only_test_tool"])
    expect(Object.keys(yield* mcp.prompts())).toEqual(["prompt-only:review"])
    expect(Object.keys(yield* mcp.resources())).toEqual(["resource-only:docs://readme"])
  }),
)

it.instance("connect and disconnect fail for unknown servers", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    for (const operation of [mcp.connect("missing"), mcp.disconnect("missing")]) {
      const exit = yield* operation.pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "MCP.NotFoundError", name: "missing" })
      }
    }
    expect(yield* mcp.status()).toEqual({})
    expect(yield* mcp.tools()).toEqual({})
  }),
)

it.instance("unavailable remote server is marked failed without tools", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ port: 0, fetch: () => new Response("unavailable", { status: 503 }) })),
      (http) => Effect.promise(() => http.stop(true)),
    )
    const mcp = yield* MCP.Service
    yield* mcp.add("unavailable", remote(server.url.toString(), 500))

    expect((yield* mcp.status()).unavailable?.status).toBe("failed")
    expect(yield* mcp.tools()).toEqual({})
  }),
  // Both HTTP and SSE retry with real 1s/2s backoffs before reporting failure.
  // Their combined retry budget already exceeds Bun's default 5s test timeout.
  { timeout: 15_000 },
)

it.instance("tools() prefixes sanitized server and tool names", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.tools = [
      { name: "tool-a", inputSchema: { type: "object" } },
      { name: "tool.b", inputSchema: { type: "object" } },
    ]
    const mcp = yield* MCP.Service
    yield* mcp.add("my.special-server", remote(server.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["my_special-server_tool-a", "my_special-server_tool_b"])
  }),
)

it.instance("calls a session MCP permission tool directly without the model tool registry", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.configureSession("ses_permission_prompt", { "permission-server": remote(server.url) }, true)

    expect(
      yield* mcp.callTool("ses_permission_prompt", "mcp__permission-server__test_tool", {
        tool_name: "Bash",
        input: { command: "pwd" },
        tool_use_id: "call-1",
      }),
    ).toMatchObject({
      content: [
        {
          type: "text",
          text: 'called:{"tool_name":"Bash","input":{"command":"pwd"},"tool_use_id":"call-1"}',
        },
      ],
    })
    const missing = yield* mcp
      .callTool("ses_permission_prompt", "mcp__permission-server__missing", {})
      .pipe(Effect.flip)
    expect(missing).toMatchObject({
      _tag: "MCP.ToolNotFoundError",
      available: ["permission-server_test_tool"],
    })
  }),
)

it.instance("interrupts a direct MCP permission tool call with the caller signal", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.toolCallDelay = 5_000
    const mcp = yield* MCP.Service
    yield* mcp.configureSession("ses_permission_abort", { permissions: remote(server.url) }, true)
    const controller = new AbortController()
    const promise = Effect.runPromiseExit(mcp.callTool("ses_permission_abort", "mcp__permissions__test_tool", {}), {
      signal: controller.signal,
    })
    controller.abort()

    expect(Exit.isFailure(yield* Effect.promise(() => promise))).toBe(true)
  }),
)

it.instance("local stdio timeout terminates the real server process", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const pidFile = path.join(test.directory, "mcp.pid")
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("hanging-stdio", {
      type: "local",
      command: [process.execPath, stdioFixture, "--hang"],
      environment: { MCP_LIFECYCLE_PID_FILE: pidFile },
      timeout: 100,
    })

    expect(statusName(result.status, "hanging-stdio")).toBe("failed")
    const pid = yield* pollWithTimeout(
      Effect.promise(async () => {
        const file = Bun.file(pidFile)
        return (await file.exists()) ? Number(await file.text()) : undefined
      }),
      "stdio fixture did not publish its pid",
    )
    yield* pollWithTimeout(
      Effect.sync(() => {
        try {
          process.kill(pid, 0)
          return undefined
        } catch {
          return true
        }
      }),
      "stdio fixture process was not terminated",
    )
  }),
)

it.instance("remote timeout aborts both real HTTP transport attempts", () =>
  Effect.gen(function* () {
    const server = yield* hangingLifecycleServer()
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("hanging-remote", remote(server.url, 100))

    expect(statusName(result.status, "hanging-remote")).toBe("failed")
    yield* pollWithTimeout(
      Effect.sync(() => (server.aborted() >= 2 ? server.aborted() : undefined)),
      "remote transport requests were not aborted",
    )
    expect(server.requests).toEqual(["POST", "GET"])
  }),
)

it.live("McpOAuthCallback.cancelPending rejects the pending callback", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => McpOAuthCallback.waitForCallback("abc123hexstate", "my-mcp-server")),
    (callback) =>
      Effect.gen(function* () {
        McpOAuthCallback.cancelPending("my-mcp-server")
        const exit = yield* Effect.tryPromise({
          try: () => callback,
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
      }),
    () => Effect.promise(() => McpOAuthCallback.stop()).pipe(Effect.ignore),
  ),
)
