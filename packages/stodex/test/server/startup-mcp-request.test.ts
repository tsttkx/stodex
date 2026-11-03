import { expect, test } from "bun:test"
import type { SessionMessage } from "@stodex-ai/core/session/message"
import { Server } from "../../src/server/server"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { isTitleRequest } from "../lib/llm-server"

test("interactive startup reaches the model while MCP discovery is blocked, then waits and calls the real tool", async () => {
  const discovery = { gate: Promise.withResolvers<void>() }
  const firstRequest = Promise.withResolvers<void>()
  const waitingRequest = Promise.withResolvers<void>()
  const invalidatedRequest = Promise.withResolvers<void>()
  const requests: unknown[] = []
  const state = { released: false, lists: 0, calls: 0, turns: 0, phase: "setup" }
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const body = await request.json()
      if (new URL(request.url).pathname === "/mcp") {
        if (body.id === undefined) return new Response(null, { status: 202 })
        const result = await (async () => {
          if (body.method === "initialize") return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "held-mcp", version: "1" } }
          if (body.method === "tools/list") {
            state.lists++
            await discovery.gate.promise
            return { tools: [{ name: "probe", description: "Test the connected MCP server", inputSchema: { type: "object", properties: {} } }] }
          }
          if (body.method === "tools/call") {
            state.calls++
            return { content: [{ type: "text", text: "REAL_MCP_RESULT" }] }
          }
          return {}
        })()
        return Response.json({ jsonrpc: "2.0", id: body.id, result })
      }
      const turn = isTitleRequest(body) ? 0 : ++state.turns
      if (turn > 0) requests.push(body)
      if (turn === 1) firstRequest.resolve()
      if (turn === 2) waitingRequest.resolve()
      if (turn === 5) invalidatedRequest.resolve()
      const tool = turn === 2 ? { name: "WaitForMcpServers", arguments: JSON.stringify({ servers: ["slow"] }) }
        : turn === 3 ? { name: "slow_probe", arguments: "{}" } : undefined
      const chunk = (delta: object, finish_reason: string | null = null) => ({
        id: "chatcmpl-mcp-startup", object: "chat.completion.chunk", created: 1, model: "startup-model",
        choices: [{ index: 0, delta, finish_reason }],
      })
      return new Response([
        chunk(tool ? { tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: tool }] } : { role: "assistant", content: "STARTUP_MCP_OK" }),
        { ...chunk({}, tool ? "tool_calls" : "stop"), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ].map((item) => "data: " + JSON.stringify(item) + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const pending: Promise<unknown>[] = []
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(new Error("Blocked MCP startup: " + JSON.stringify(state))), 25_000)
  // A deadline must remain handled even if an earlier assertion fails.
  void timeout.promise.catch(() => undefined)
  try {
    await using directory = await tmpdir({ config: {
      formatter: false, lsp: false, autoMemoryEnabled: false,
      model: "startup-test/startup-model",
      permission: { "*": "allow" },
      mcp: { slow: { type: "remote", url: provider.url.origin + "/mcp", oauth: false } },
      provider: { "startup-test": {
        npm: "@ai-sdk/openai-compatible", options: { baseURL: provider.url.origin + "/v1", apiKey: "test" },
        models: { "startup-model": { limit: { context: 64000, output: 2048 } } },
      } },
    } })
    const request = async (route: string, body?: unknown, method = "POST") => {
      state.phase = route
      const response = await Server.Default().app.request(route, {
        method, headers: { "x-stodex-directory": directory.path, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(route + ": " + await response.text())
      return response.status === 204 ? undefined : response.json()
    }
    const { data: session } = await request("/api/session", { location: { directory: directory.path }, agent: "general" })
    const base = "/api/session/" + session.id
    await request(base + "/runtime/open", {})
    await request("/config/providers", undefined, "GET")
    await request(base + "/prompt", { prompt: { text: "Answer immediately without MCP", execution: { interactive: true } }, resume: false })
    const started = performance.now()
    const first = request(base + "/resume", {})
    pending.push(first)
    await Promise.race([firstRequest.promise, timeout.promise])
    expect(state.released).toBe(false)
    expect(state.lists).toBe(1)
    expect(state.calls).toBe(0)
    console.log("BLOCKED_MCP_TO_FIRST_MODEL_REQUEST_MS", Math.round(performance.now() - started))
    await first
    await request(base + "/prompt", { prompt: { text: "Wait for slow, then call its probe", execution: { interactive: true } }, resume: false })
    const next = request(base + "/resume", {})
    pending.push(next)
    await Promise.race([waitingRequest.promise, timeout.promise])
    await Promise.race([(async () => {
      while (!state.released) {
        const messages: SessionMessage.Message[] = (await request(base + "/message", undefined, "GET")).data
        if (messages.some(message => message.type === "assistant" && message.content.some(part =>
          part.type === "tool" && part.name === "WaitForMcpServers" && part.state.status === "running"))) return
        await Bun.sleep(10)
      }
    })(), timeout.promise])
    expect(state.turns).toBe(2)
    expect(state.calls).toBe(0)
    state.released = true
    discovery.gate.resolve()
    await Promise.race([next, timeout.promise])
    expect(state.turns).toBe(4)
    expect(state.calls).toBe(1)
    expect(state.lists).toBe(1)
    expect(JSON.stringify(await request(base + "/message", undefined, "GET"))).toContain("REAL_MCP_RESULT")
    // Reload owns a new MCP connection. It must not reintroduce the same wait.
    discovery.gate = Promise.withResolvers<void>()
    state.released = false
    await request("/config", { provider: { "startup-test": { options: { apiKey: "after-invalidation" } } } }, "PATCH")
    await request("/config/providers", undefined, "GET")
    await request(base + "/prompt", { prompt: { text: "Continue after configuration reload", execution: { interactive: true } }, resume: false })
    const reloaded = request(base + "/resume", {})
    pending.push(reloaded)
    await Promise.race([invalidatedRequest.promise, timeout.promise])
    expect(state.released).toBe(false)
    expect(state.lists).toBe(2)
    expect(JSON.stringify(requests.at(-1))).toContain("REAL_MCP_RESULT")
    await reloaded
  } finally {
    clearTimeout(timer)
    state.released = true
    discovery.gate.resolve()
    await Promise.allSettled(pending)
    await disposeAllInstances()
    await resetDatabase()
    await provider.stop(true)
  }
}, 40_000)
