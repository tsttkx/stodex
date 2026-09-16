import { appendFile } from "node:fs/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

if (process.env.MCP_AGENT_STARTS) await appendFile(process.env.MCP_AGENT_STARTS, `${process.pid}\n`)
const server = new Server(
  { name: "agent-definition-fixture", version: "1" },
  {
    capabilities: { tools: {} },
    instructions: "Agent scoped MCP fixture instructions.",
  },
)
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: process.argv[2] ?? "probe",
      description: "Reports the actual MCP process and working directory.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}))
server.setRequestHandler(CallToolRequestSchema, async () => {
  if (process.env.MCP_AGENT_CALLS) await appendFile(process.env.MCP_AGENT_CALLS, `${process.pid}\n`)
  return { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, cwd: process.cwd() }) }] }
})
await server.connect(new StdioServerTransport())
