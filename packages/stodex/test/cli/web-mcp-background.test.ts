import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"

cliIt.live(
  "cold Web replies bypass MCP discovery and waiting refreshes only the requested server",
  ({ home, llm }) =>
    Effect.gen(function* () {
      const servers = yield* Effect.forEach(["needed", "unrelated"], (name) =>
        Effect.acquireRelease(
          Effect.promise(async () => {
            const gate = Promise.withResolvers<void>()
            let discoveries = 0
            let calls = 0
            const protocol = new Server({ name, version: "1" }, { capabilities: { tools: {} } })
            protocol.setRequestHandler(ListToolsRequestSchema, async () => {
              discoveries++
              await gate.promise
              return {
                tools: [{ name: "lookup", description: "Look up a value", inputSchema: { type: "object" as const } }],
              }
            })
            protocol.setRequestHandler(CallToolRequestSchema, async () => {
              calls++
              return { content: [{ type: "text" as const, text: "MCP_LOOKUP_DONE" }] }
            })
            const transport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
              enableJsonResponse: true,
            })
            await protocol.connect(transport)
            const http = Bun.serve({ port: 0, idleTimeout: 255, fetch: (request) => transport.handleRequest(request) })
            return { gate, protocol, http, name, discoveries: () => discoveries, calls: () => calls }
          }),
          (server) =>
            Effect.promise(async () => {
              server.gate.resolve()
              await server.protocol.close().catch(() => {})
              server.http.stop(true)
            }),
        ),
      )
      const config = {
        ...testProviderConfig(llm.url),
        mcp: Object.fromEntries(
          servers.map((server) => [server.name, { type: "remote", url: server.http.url.toString(), oauth: false }]),
        ),
      }
      const hosts = SessionHost.manager({
        stateDirectory: path.join(home, "mcp-host"),
        env: { ...isolatedEnv(home, JSON.stringify(config)), STODEX_DISABLE_AUTO_MEMORY: "1" },
      })
      const owner = SessionSchema.ID.create()
      yield* Effect.addFinalizer(() => hosts.stop(owner).pipe(Effect.ignore))
      const host = yield* hosts.ensure({ sessionID: owner, directory: home })
      const post = async (route: string, body: unknown) => {
        const response = await fetch(host.url + route, {
          method: "POST",
          headers: {
            ...host.headers,
            Origin: host.url,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
        return response.json()
      }
      const id = SessionSchema.ID.create()
      yield* Effect.promise(() => post("/session", { id, metadata: { webSession: true, interactive: true } }))
      const submit = (text: string) =>
        Effect.promise(() =>
          post(`/web/session/${id}/submit`, {
            id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
            agent: "general",
            model: { providerID: "test", id: "test-model" },
            prompt: { text, execution: { interactive: true } },
          }),
        )
      const mainHits = llm.hits.pipe(
        Effect.map((hits) => hits.filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)),
      )
      const waitForTurns = (count: number) =>
        pollWithTimeout(
          mainHits.pipe(Effect.map((hits) => (hits.length >= count ? true : undefined))),
          "model turn did not start",
          "10 seconds",
        )
      const history = Effect.promise(async () =>
        (await fetch(`${host.url}/api/session/${id}/message`, { headers: host.headers })).text(),
      )
      yield* llm.push(reply().text("ORDINARY_DONE").stop())
      const started = performance.now()
      yield* submit("ordinary greeting")
      yield* pollWithTimeout(
        history.pipe(Effect.map((text) => (text.includes("ORDINARY_DONE") ? true : undefined))),
        "cold reply blocked on MCP",
        "10 seconds",
      )
      console.info({ coldReplyMs: Math.round(performance.now() - started), discoveryReleased: false })
      expect(servers.map((server) => server.calls())).toEqual([0, 0])
      yield* pollWithTimeout(
        Effect.sync(() => (servers.every((server) => server.discoveries() === 1) ? true : undefined)),
        "MCP must connect in background",
      )
      yield* llm.push(
        reply().tool("WaitForMcpServers", { servers: ["needed"] }),
        reply().tool("needed_lookup", {}),
        reply().text("TOOL_DONE").stop(),
      )
      yield* submit("use needed MCP")
      yield* waitForTurns(2)
      servers[0]!.gate.resolve()
      yield* pollWithTimeout(
        history.pipe(Effect.map((text) => (text.includes("TOOL_DONE") ? true : undefined))),
        "requested tool did not become available",
        "10 seconds",
      )
      expect(servers.map((server) => server.calls())).toEqual([1, 0])
      const hits = yield* mainHits
      expect(JSON.stringify(hits[0]!.body)).toContain("WaitForMcpServers")
      expect(JSON.stringify(hits[2]!.body)).toContain("needed_lookup")
      expect(JSON.stringify(hits[2]!.body)).not.toContain('"name":"unrelated_lookup"')
      yield* llm.push(reply().tool("WaitForMcpServers", { servers: ["unrelated"] }))
      yield* submit("wait then stop")
      yield* waitForTurns(5)
      yield* Effect.promise(() => post(`/web/session/${id}/interrupt`, { inputIDs: [] }))
      yield* llm.push(reply().text("AFTER_STOP_DONE").stop())
      yield* submit("ordinary after stop")
      yield* pollWithTimeout(
        history.pipe(Effect.map((text) => (text.includes("AFTER_STOP_DONE") ? true : undefined))),
        "Stop must cancel only the waiting conversation",
        "10 seconds",
      )
      expect(servers.map((server) => server.discoveries())).toEqual([1, 1])
    }),
  180_000,
)
