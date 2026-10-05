import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { McpCatalog } from "@/mcp/catalog"
import { Effect } from "effect"

const options = { toolCallId: "call_mcp", abortSignal: new AbortController().signal } as any

test("collision names are stable across catalog order and keep unrelated legacy names", () => {
  const entries = [
    { server: "a_b", name: "c" },
    { server: "a", name: "b_c" },
    { server: "ordinary", name: "read" },
    { server: "foo.bar", name: "read" },
    { server: "foo_bar", name: "read" },
  ]
  const names = McpCatalog.toolNames(entries)
  expect(new Set(names).size).toBe(entries.length)
  expect(names[2]).toBe("ordinary_read")
  expect(names).toEqual(McpCatalog.toolNames(entries.toReversed()).toReversed())
  expect(names.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true)
})

test("crafted legacy names cannot displace a stable disambiguated identity", () => {
  const entries = [
    { server: "a_b", name: "c" },
    { server: "a", name: "b_c" },
  ]
  const names = McpCatalog.toolNames(entries)
  const crafted = { server: "mcp_", name: names[0]!.slice(5) }
  const combined = McpCatalog.toolNames([...entries, crafted])
  expect(combined.slice(0, 2)).toEqual(names)
  expect(new Set(combined).size).toBe(3)
  expect(McpCatalog.toolNames([crafted, ...entries]).slice(1)).toEqual(names)
})

function clientReturning(result: unknown) {
  return {
    callTool: async () => result,
  } as unknown as Client
}

function mcpTool() {
  return {
    name: "screenshot",
    description: "Take a screenshot",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  } as any
}

describe("McpCatalog.convertTool", () => {
  test("preserves content when structuredContent is also present", async () => {
    const content = [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }]
    const structuredContent = { image: { mimeType: "image/png", data: "AAAA" } }
    const converted = McpCatalog.convertTool(mcpTool(), clientReturning({ content, structuredContent }))

    const output = await converted.execute?.({}, options)

    expect(output).toMatchObject({ content, structuredContent })
  })

  test("falls back to structuredContent only when content is absent", async () => {
    const structuredContent = { results: [{ title: "one" }] }
    const converted = McpCatalog.convertTool(mcpTool(), clientReturning({ content: [], structuredContent }))

    const output = await converted.execute?.({}, options)

    expect(output).toMatchObject({
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    })
  })
})

test("preserves output schema validation across paginated tool discovery", async () => {
  const server = new Server({ name: "pagination", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
    Promise.resolve(
      params?.cursor === "page-2"
        ? {
            tools: [
              {
                name: "second",
                inputSchema: { type: "object" },
                outputSchema: {
                  type: "object",
                  properties: { value: { type: "number" } },
                  required: ["value"],
                },
              },
            ],
          }
        : {
            tools: [
              {
                name: "first",
                inputSchema: { type: "object" },
                outputSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                  required: ["value"],
                },
              },
            ],
            nextCursor: "page-2",
          },
    ),
  )
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    Promise.resolve({
      content: [],
      structuredContent: { value: params.name === "first" ? 42 : 1 },
    }),
  )

  const client = new Client({ name: "pagination-test", version: "1.0.0" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])

  try {
    const tools = await Effect.runPromise(McpCatalog.defs(client))
    expect(tools?.map((tool) => tool.name)).toEqual(["first", "second"])
    await expect(client.callTool({ name: "first", arguments: {} })).rejects.toThrow(
      "Structured content does not match the tool's output schema",
    )
  } finally {
    await Promise.all([client.close(), server.close()])
  }
})

test("applies a default timeout to MCP catalog requests", async () => {
  const timeouts: number[] = []
  const client = {
    getServerCapabilities: () => ({ prompts: {}, resources: {} }),
    listPrompts: (_params: unknown, options: { timeout?: number }) => {
      timeouts.push(options.timeout ?? 0)
      return Promise.resolve({ prompts: [] })
    },
    listResources: (_params: unknown, options: { timeout?: number }) => {
      timeouts.push(options.timeout ?? 0)
      return Promise.resolve({ resources: [] })
    },
    listResourceTemplates: (_params: unknown, options: { timeout?: number }) => {
      timeouts.push(options.timeout ?? 0)
      return Promise.resolve({ resourceTemplates: [] })
    },
  } as unknown as Client

  await Promise.all([McpCatalog.prompts(client), McpCatalog.resources(client), McpCatalog.resourceTemplates(client)])

  expect(timeouts).toEqual([30_000, 30_000, 30_000])
})
