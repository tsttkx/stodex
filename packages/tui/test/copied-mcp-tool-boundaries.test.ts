import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ListResourcesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import type { ToolUseContext } from "../src-ccb/Tool"
import { getDefaultAppState } from "../src-ccb/state/AppStateStore"
import { createStore } from "../src-ccb/state/store"
import type { ConnectedMCPServer } from "../src-ccb/services/mcp/types"
import { fetchResourcesForClient } from "../src-ccb/services/mcp/client"
import { FileStateCache } from "../src-ccb/utils/fileStateCache"
import { createAssistantMessage } from "../src-ccb/utils/messages"
import { ListMcpResourcesTool } from "../src-ccb/_packages/builtin-tools/src/tools/ListMcpResourcesTool/ListMcpResourcesTool"
import { ReadMcpResourceTool } from "../src-ccb/_packages/builtin-tools/src/tools/ReadMcpResourceTool/ReadMcpResourceTool"
import { createMcpAuthTool } from "../src-ccb/_packages/builtin-tools/src/tools/McpAuthTool/McpAuthTool"
import "../src-claude/stodex/runtime"

function context(clients: ConnectedMCPServer[] = []) {
  const store = createStore(getDefaultAppState())
  const value: ToolUseContext = {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: "fixture",
      tools: [],
      verbose: false,
      thinkingConfig: { type: "disabled" },
      mcpClients: clients,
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
  return value
}

test("copied MCP resource tools use their own real SDK connection and resource cache", async () => {
  const server = new Server({ name: "resource-fixture", version: "1" }, { capabilities: { resources: {} } })
  const client = new Client({ name: "resource-client", version: "1" })
  const requests: string[] = []
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    requests.push("list")
    return { resources: [{ uri: "fixture://document", name: "Document", mimeType: "text/plain" }] }
  })
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    requests.push(request.params.uri)
    return { contents: [{ uri: request.params.uri, mimeType: "text/plain", text: "Actual MCP resource content" }] }
  })
  const transport = InMemoryTransport.createLinkedPair()
  await server.connect(transport[0])
  await client.connect(transport[1])
  const connection: ConnectedMCPServer = {
    name: `resource-${randomUUID()}`,
    type: "connected",
    client,
    capabilities: client.getServerCapabilities() ?? {},
    config: { type: "sdk", name: "resource-fixture", scope: "dynamic" },
    cleanup: () => client.close(),
  }
  try {
    const toolsContext = context([connection])
    expect(await fetchResourcesForClient(connection)).toHaveLength(1)
    expect(await ListMcpResourcesTool.call({ server: connection.name }, toolsContext)).toEqual({
      data: [{ uri: "fixture://document", name: "Document", mimeType: "text/plain", server: connection.name }],
    })
    expect(requests).toEqual(["list"])
    expect(
      await ReadMcpResourceTool.call({ server: connection.name, uri: "fixture://document" }, toolsContext),
    ).toEqual({
      data: {
        contents: [{ uri: "fixture://document", mimeType: "text/plain", text: "Actual MCP resource content" }],
      },
    })
    expect(requests).toEqual(["list", "fixture://document"])
    await expect(ListMcpResourcesTool.call({ server: "missing" }, toolsContext)).rejects.toThrow("not found")
    await expect(
      ReadMcpResourceTool.call({ server: "missing", uri: "fixture://document" }, toolsContext),
    ).rejects.toThrow("not found")
    expect(ListMcpResourcesTool.isReadOnly()).toBe(true)
    expect(ReadMcpResourceTool.isReadOnly()).toBe(true)
  } finally {
    fetchResourcesForClient.cache.delete(connection.name)
    await client.close()
    await server.close()
  }
})

test("copied MCP auth tool preserves permission and unsupported transport behavior in its own context", async () => {
  const toolsContext = context()
  const previous = toolsContext.getAppState()
  const parent = createAssistantMessage({ content: "MCP auth boundary fixture" })
  const tool = createMcpAuthTool("fixture", {
    type: "stdio",
    command: "unavailable-fixture-command",
    args: [],
    scope: "user",
  })
  expect(tool.isReadOnly({})).toBe(false)
  expect(tool.isConcurrencySafe({})).toBe(false)
  expect(await tool.checkPermissions({}, toolsContext)).toEqual({ behavior: "allow", updatedInput: {} })
  const result = await tool.call(
    {},
    toolsContext,
    async () => ({ behavior: "deny", message: "No host tool execution in this test" }),
    parent,
  )
  expect(result.data.status).toBe("unsupported")
  expect(result.data.message).toContain("does not support OAuth")
  expect(toolsContext.getAppState()).toBe(previous)
})
