import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { ListResourcesRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import type { ToolUseContext } from "../../src-ccb/Tool"
import { getDefaultAppState } from "../../src-ccb/state/AppStateStore"
import { createStore } from "../../src-ccb/state/store"
import { clearServerCache } from "../../src-ccb/services/mcp/client"
import { FileStateCache } from "../../src-ccb/utils/fileStateCache"
import { createAssistantMessage } from "../../src-ccb/utils/messages"
import { createMcpAuthTool } from "../../src-ccb/_packages/builtin-tools/src/tools/McpAuthTool/McpAuthTool"
import "../../src-claude/stodex/runtime"

const requests: string[] = []
const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
const servers: Server[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    requests.push(url.pathname)
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] })
    }
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        registration_endpoint: `${url.origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      })
    }
    if (url.pathname === "/register") {
      const registration: unknown = await request.json()
      assert.ok(registration && typeof registration === "object" && !Array.isArray(registration))
      return Response.json({ ...registration, client_id: "fixture-client" }, { status: 201 })
    }
    if (url.pathname === "/token") {
      return Response.json({ access_token: "fixture-access-token", token_type: "Bearer", expires_in: 3600 })
    }
    if (url.pathname === "/mcp") {
      if (request.headers.get("authorization") !== "Bearer fixture-access-token") {
        return new Response("Authorization required", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        })
      }
      const existing = sessions.get(request.headers.get("mcp-session-id") ?? "")
      if (existing) return existing.handleRequest(request)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          sessions.set(id, transport)
        },
      })
      const mcp = new Server({ name: "oauth-fixture", version: "1" }, { capabilities: { resources: {}, tools: {} } })
      mcp.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [{ uri: "fixture://authenticated", name: "Authenticated resource" }],
      }))
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "read_authenticated", inputSchema: { type: "object" } }],
      }))
      servers.push(mcp)
      await mcp.connect(transport)
      return transport.handleRequest(request)
    }
    return new Response("Not found", { status: 404 })
  },
})
const name = `oauth-${randomUUID()}`
const config = { type: "http", url: `http://127.0.0.1:${server.port}/mcp`, scope: "dynamic" } as const
const tool = createMcpAuthTool(name, config)
const ready = Promise.withResolvers<void>()
const state = getDefaultAppState()
const store = createStore<typeof state>(
  { ...state, mcp: { ...state.mcp, clients: [{ name, type: "needs-auth", config }], tools: [tool] } },
  ({ newState }) => {
    if (newState.mcp.clients.some((client) => client.name === name && client.type === "connected")) ready.resolve()
  },
)
const context: ToolUseContext = {
  options: {
    commands: [],
    debug: false,
    mainLoopModel: "fixture",
    tools: [tool],
    verbose: false,
    thinkingConfig: { type: "disabled" },
    mcpClients: [],
    mcpResources: {},
    isNonInteractiveSession: true,
    agentDefinitions: { activeAgents: [], allAgents: [] },
  },
  abortController: new AbortController(),
  readFileState: new FileStateCache(10, 1024),
  messages: [],
  getAppState: store.getState,
  setAppState: store.setState,
  setInProgressToolUseIDs() {},
  setResponseLength() {},
  updateFileHistoryState() {},
  updateAttributionState() {},
}
try {
  const result = await tool.call(
    {},
    context,
    async () => ({ behavior: "deny", message: "No host tool execution in this fixture" }),
    createAssistantMessage({ content: "Local OAuth fixture" }),
  )
  assert.equal(result.data.status, "auth_url", JSON.stringify(result.data))
  assert.ok(result.data.authUrl)
  const authorization = new URL(result.data.authUrl)
  assert.equal(authorization.origin, `http://127.0.0.1:${server.port}`)
  assert.equal(authorization.searchParams.get("client_id"), "fixture-client")
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256")
  const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "")
  assert.ok(["localhost", "127.0.0.1"].includes(callback.hostname))
  callback.searchParams.set("code", "fixture-authorization-code")
  callback.searchParams.set("state", authorization.searchParams.get("state") ?? "")
  assert.equal((await fetch(callback)).ok, true)
  await ready.promise
  const connected = store.getState().mcp
  assert.equal(
    connected.tools.some((candidate) => candidate.name === tool.name),
    false,
  )
  assert.equal(
    connected.tools.some((candidate) => candidate.name.endsWith("__read_authenticated")),
    true,
  )
  assert.equal(
    connected.tools.some((candidate) => candidate.name === "ReadMcpResourceTool"),
    true,
  )
  assert.equal(connected.resources[name]?.[0]?.uri, "fixture://authenticated")
  assert.ok(requests.includes("/token"))
  assert.ok(requests.includes("/mcp"))
  console.log("COPIED_MCP_AUTH_BOUNDARY_OK")
} finally {
  await clearServerCache(name, config)
  await Promise.all(servers.map((mcp) => mcp.close()))
  await server.stop(true)
}
