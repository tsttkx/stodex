import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

if (process.env.MCP_ISOLATION_FAIL_FILE && (await Bun.file(process.env.MCP_ISOLATION_FAIL_FILE).exists()))
  process.exit(1)

const server = new Server(
  { name: "isolation-fixture", version: "1" },
  {
    capabilities: { tools: {} },
    instructions: "Use the listed tools.",
  },
)
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: process.argv[2] ?? "ask", inputSchema: { type: "object", properties: { label: { type: "string" } } } },
  ],
}))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const result = await server.elicitInput(
    {
      mode: "form",
      message: `${String(request.params.arguments?.label ?? "question")} pid=${process.pid}`,
      requestedSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
    },
    { signal: extra.signal },
  )
  return { content: [{ type: "text", text: JSON.stringify({ result, pid: process.pid, name: request.params.name }) }] }
})
await server.connect(new StdioServerTransport())
