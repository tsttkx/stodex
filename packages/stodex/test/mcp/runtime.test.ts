import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { CallToolRequestSchema, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { McpRuntime } from "@/mcp/runtime"

describe("Claude MCP deadlines", () => {
  test("separates connection, network, idle, total and background settings", () => {
    expect(McpRuntime.timeouts(undefined, "local", {})).toEqual({
      overall: 100_000_000,
      idle: 1_800_000,
      network: 60_000,
      background: 120_000,
    })
    expect(McpRuntime.timeouts(undefined, "remote", {}).idle).toBe(300_000)
    expect(McpRuntime.timeouts(999, "remote", {}).overall).toBe(100_000_000)
    expect(McpRuntime.timeouts(600_000, "remote", {}).idle).toBe(600_000)
    expect(
      McpRuntime.timeouts(undefined, "remote", {
        MCP_TIMEOUT: "90000",
        MCP_TOOL_TIMEOUT: "500",
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
        CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
      }),
    ).toEqual({ overall: 500, idle: 500, network: 90000, background: 0 })
    expect(
      McpRuntime.timeouts(NaN, "remote", {
        MCP_TIMEOUT: "invalid",
        MCP_TOOL_TIMEOUT: "NaN",
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "-1",
        CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "Infinity",
      }),
    ).toEqual(McpRuntime.timeouts(undefined, "remote", {}))
  })

  test("progress cannot extend a tool call beyond its total timeout", async () => {
    const client = new Client({ name: "deadline-client", version: "1" })
    const server = new Server({ name: "deadline-server", version: "1" }, { capabilities: { tools: {} } })
    const progress: number[] = []
    const cancelled = Promise.withResolvers<void>()
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const timer = setInterval(() => {
        void server.notification({
          method: "notifications/progress",
          params: { progressToken: request.params._meta!.progressToken!, progress: Date.now() },
        })
      }, 5)
      await new Promise<void>((resolve) =>
        extra.signal.addEventListener(
          "abort",
          () => {
            clearInterval(timer)
            cancelled.resolve()
            resolve()
          },
          { once: true },
        ),
      )
      return { content: [] }
    })
    const transport = InMemoryTransport.createLinkedPair()
    await server.connect(transport[1])
    await client.connect(transport[0])
    try {
      const deadlines = McpRuntime.timeouts(undefined, "local", { MCP_TOOL_TIMEOUT: "500" })
      await expect(
        client.callTool({ name: "wait", arguments: {} }, CallToolResultSchema, {
          timeout: deadlines.idle,
          maxTotalTimeout: deadlines.overall,
          resetTimeoutOnProgress: true,
          onprogress: (event) => progress.push(event.progress),
        }),
      ).rejects.toThrow(/timeout/i)
      await cancelled.promise
      expect(progress.length).toBeGreaterThan(0)
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("POST deadlines abort a real stalled request and keep caller cancellation distinct", async () => {
    const received = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        if (request.method === "GET") return new Response("ready")
        received.resolve()
        return response.promise
      },
    })
    try {
      await fetch(server.url).then((response) => response.text())
      await expect(McpRuntime.fetchWithTimeout(1_000)(server.url, { method: "POST" })).rejects.toMatchObject({
        name: "TimeoutError",
      })
      await received.promise
      const controller = new AbortController()
      const reason = new Error("user cancelled")
      controller.abort(reason)
      await expect(
        McpRuntime.fetchWithTimeout(30)(server.url, { method: "POST", signal: controller.signal }),
      ).rejects.toBe(reason)
    } finally {
      // Bun waits for pending fetch handlers even after stop(true) closes their
      // sockets. Release the fixture's stalled response so teardown can finish.
      response.resolve(new Response("fixture released"))
      await server.stop(true)
    }
  })

  test("only transient connection failures qualify for discovery retries", () => {
    expect(McpRuntime.transient(new Error("connection reset"))).toBe(true)
    expect(McpRuntime.transient({ code: 503 })).toBe(true)
    expect(McpRuntime.transient({ code: 401 })).toBe(false)
    expect(McpRuntime.transient(new Error("Request timed out"))).toBe(false)
    expect(McpRuntime.transient(new Error("user cancelled"))).toBe(false)
  })
})
