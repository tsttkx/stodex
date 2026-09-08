import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

if (process.argv.includes("--hang")) {
  const pidFile = process.env.MCP_LIFECYCLE_PID_FILE
  if (!pidFile) throw new Error("MCP_LIFECYCLE_PID_FILE is required")
  await Bun.write(pidFile, String(process.pid))
  await new Promise(() => {})
}

const server = new Server({ name: "mcp-lifecycle-stdio", version: "1.0.0" }, { capabilities: { tools: {} } })
const urlElicitation = process.argv.includes("--elicit-url")
const abortElicitation = process.argv.includes("--elicit-abort")

server.setRequestHandler(ListToolsRequestSchema, () =>
  Promise.resolve({
    tools: [
      {
        name: urlElicitation ? "elicit_url" : abortElicitation ? "elicit_abort" : "current_directory",
        description: urlElicitation
          ? "Requests URL elicitation"
          : abortElicitation
            ? "Aborts form elicitation"
            : process.cwd(),
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }),
)

server.setRequestHandler(CallToolRequestSchema, async () => {
  if (!urlElicitation && !abortElicitation)
    return { content: [{ type: "text", text: "called" }] }
  const readyFile = process.env.MCP_ELICITATION_READY_FILE
  if (!readyFile) throw new Error("MCP_ELICITATION_READY_FILE is required")
  if (abortElicitation) {
    const controller = new AbortController()
    const result = server.elicitInput(
      {
        mode: "form",
        message: "Enter a code",
        requestedSchema: {
          type: "object",
          properties: { code: { type: "string" } },
        },
      },
      { signal: controller.signal },
    )
    while (!(await Bun.file(readyFile).exists())) await Bun.sleep(5)
    controller.abort()
    const cancelledFile = process.env.MCP_ELICITATION_CANCELLED_FILE
    if (!cancelledFile) throw new Error("MCP_ELICITATION_CANCELLED_FILE is required")
    while (!(await Bun.file(cancelledFile).exists())) await Bun.sleep(5)
    await result.catch(() => undefined)
    return { content: [{ type: "text", text: "aborted" }] }
  }
  const result = server.elicitInput({
    mode: "url",
    message: "Authorize the MCP server",
    url: "https://example.com/authorize",
    elicitationId: "auth-early",
  })
  while (!(await Bun.file(readyFile).exists())) await Bun.sleep(5)
  await server.notification({
    method: "notifications/elicitation/complete",
    params: { elicitationId: "auth-early" },
  })
  return { content: [{ type: "text", text: JSON.stringify(await result) }] }
})

await server.connect(new StdioServerTransport())
