import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { createStodexClient, type McpProjectResponse, type McpStatus } from "@stodex-ai/sdk/v2/client"
import { parseWebMcpArgs, runWebMcpAction } from "./web-mcp-command"

async function fixture(options?: {
  pending?: boolean
  invalid?: boolean
  fail?: string
  offline?: string
  beforeProject?: () => Promise<void>
}) {
  const project: McpProjectResponse = {
    pending: options?.pending ? [{ name: "alpha", configPath: "D:/repo/.mcp.json" }] : [],
    errors: options?.invalid ? [{ path: "D:/repo/.mcp.json", message: "Invalid MCP configuration" }] : [],
  }
  const statuses: Record<string, McpStatus> = {
    alpha: { status: "disabled" },
    beta: { status: "connected" },
    ide: { status: "connected" },
  }
  const writes: { name: string; enabled: boolean; directory: string | null }[] = []
  const connections: string[] = []
  const reply = async (request: Request) => {
    const headers = {
      "access-control-allow-origin": request.headers.get("origin") ?? "*",
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "*",
      "access-control-allow-credentials": "true",
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers })
    const url = new URL(request.url)
    if (url.pathname === "/mcp/project") {
      await options?.beforeProject?.()
      return Response.json(project, { headers })
    }
    if (url.pathname === "/mcp") return Response.json(statuses, { headers })
    const connection = url.pathname.match(/^\/mcp\/([^/]+)\/(connect|auth\/authenticate)$/)
    if (connection && request.method === "POST") {
      connections.push(url.pathname)
      statuses[decodeURIComponent(connection[1]!)] = { status: "connected" }
      return Response.json(connection[2] === "connect" ? true : { status: "connected" }, { headers })
    }
    const match = url.pathname.match(/^\/mcp\/([^/]+)\/enabled$/)
    if (!match || request.method !== "PUT")
      return Response.json({ message: "Unexpected endpoint" }, { status: 404, headers })
    const name = decodeURIComponent(match[1]!)
    const input = (await request.json()) as { enabled: boolean }
    writes.push({
      name,
      enabled: input.enabled,
      directory: request.headers.has("x-stodex-directory")
        ? decodeURIComponent(request.headers.get("x-stodex-directory")!)
        : url.searchParams.get("directory"),
    })
    if (name === options?.fail)
      return Response.json({ message: "Configuration is read-only" }, { status: 403, headers })
    statuses[name] =
      name === options?.offline
        ? { status: "failed", error: "MCP process exited" }
        : { status: input.enabled ? "connected" : "disabled" }
    return Response.json(true, { headers })
  }
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const response = await reply(
      new Request(new URL(incoming.url ?? "/", "http://127.0.0.1"), {
        method: incoming.method,
        headers: Object.fromEntries(
          Object.entries(incoming.headers).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, Array.isArray(value) ? value.join(",") : value]],
          ),
        ),
        body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
      }),
    )
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Test server did not expose a port")
  return {
    project,
    statuses,
    writes,
    connections,
    client: createStodexClient({ baseUrl: `http://127.0.0.1:${address.port}`, directory: "D:/repo" }),
    [Symbol.dispose]() {
      server.closeAllConnections()
      server.close()
    },
  }
}

describe("Web MCP CLI adapter", () => {
  test.each(["enable", "disable", "reconnect", "authenticate"] as const)(
    "a late project read cannot %s after the captured settings owner changes",
    async (action) => {
      const arrived = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const owner = { active: true }
      using data = await fixture({
        beforeProject: () => {
          arrived.resolve()
          return release.promise
        },
      })
      const result = runWebMcpAction(
        data.client,
        { action, target: action === "disable" ? "beta" : "alpha" },
        {
          current: () => owner.active,
        },
      ).then(
        () => "unexpected success",
        (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
      )
      await arrived.promise
      owner.active = false
      release.resolve()
      expect(await result).toBe("AbortError")
      expect(data.writes).toEqual([])
      expect(data.connections).toEqual([])
    },
  )

  test("preserves CLI action/target syntax, including names with spaces and panel fallbacks", () => {
    expect(parseWebMcpArgs(" enable ")).toEqual({ action: "enable", all: true })
    expect(parseWebMcpArgs("disable all")).toEqual({ action: "disable", all: true })
    expect(parseWebMcpArgs("reconnect all")).toEqual({ action: "reconnect", target: "all" })
    expect(parseWebMcpArgs("disable Server With Spaces")).toEqual({ action: "disable", target: "Server With Spaces" })
    expect(parseWebMcpArgs("reconnect alpha")).toEqual({ action: "reconnect", target: "alpha" })
    for (const value of [
      undefined,
      "",
      "reconnect",
      "ENABLE alpha",
      "invalid alpha",
      "no-redirect",
      "authenticate alpha",
    ])
      expect(parseWebMcpArgs(value)).toBeUndefined()
  })

  test("uses persistent enabled writes in the owning directory and is idempotent", async () => {
    using data = await fixture()
    expect((await runWebMcpAction(data.client, { action: "enable", target: "alpha" })).error).toBeUndefined()
    expect(data.writes).toEqual([{ name: "alpha", enabled: true, directory: "D:/repo" }])
    expect((await runWebMcpAction(data.client, { action: "enable", target: "alpha" })).message).toContain(
      "already enabled",
    )
    expect(data.writes).toHaveLength(1)
    await runWebMcpAction(data.client, { action: "disable", target: "alpha" })
    await runWebMcpAction(data.client, { action: "disable", target: "alpha" })
    expect(data.writes).toHaveLength(2)
    expect(data.writes[1]?.enabled).toBe(false)
  })

  test("all excludes IDE, skips matching states and reports unknown/case-mismatched names without writes", async () => {
    using data = await fixture()
    const result = await runWebMcpAction(data.client, { action: "disable", all: true })
    expect(result.message).toBe("Disabled 1 MCP server(s)")
    expect(data.writes.map((item) => item.name)).toEqual(["beta"])
    expect(data.statuses.ide?.status).toBe("connected")
    expect((await runWebMcpAction(data.client, { action: "enable", target: "Alpha" })).error).toContain("not found")
    expect((await runWebMcpAction(data.client, { action: "disable", target: "ide" })).error).toContain("not found")
    expect(data.writes).toHaveLength(1)
  })

  test.each([{ pending: true }, { invalid: true }])(
    "project approval/configuration gates prevent all mutations: %j",
    async (options) => {
      using data = await fixture(options)
      const result = await runWebMcpAction(data.client, { action: "enable", all: true })
      expect(result.project.pending.length + result.project.errors.length).toBe(1)
      expect(data.writes).toEqual([])
      expect(data.statuses.alpha?.status).toBe("disabled")
    },
  )

  test("partial failures retain real successful state and report the failed server", async () => {
    using data = await fixture({ fail: "beta" })
    data.statuses.alpha = { status: "connected" }
    const result = await runWebMcpAction(data.client, { action: "disable", all: true })
    expect(result.error).toContain("beta: Configuration is read-only")
    expect(result.statuses.alpha?.status).toBe("disabled")
    expect(result.statuses.beta?.status).toBe("connected")
    expect(data.writes).toHaveLength(2)
  })

  test("HTTP success with failed connection never claims enable succeeded", async () => {
    using data = await fixture({ offline: "alpha" })
    const result = await runWebMcpAction(data.client, { action: "enable", target: "alpha" })
    expect(result.error).toContain("alpha: MCP process exited")
    expect(result.message).toBeUndefined()
    expect(result.statuses.alpha?.status).toBe("failed")
  })

  test("reconnect and interactive authentication preserve their real endpoints and respect approval gates", async () => {
    using data = await fixture({ pending: true })
    await runWebMcpAction(data.client, { action: "authenticate", target: "alpha" })
    expect(data.connections).toEqual([])
    data.project.pending = []
    expect((await runWebMcpAction(data.client, { action: "reconnect", target: "alpha" })).message).toContain(
      "reconnected",
    )
    data.statuses.alpha = { status: "needs_auth" }
    expect((await runWebMcpAction(data.client, { action: "authenticate", target: "alpha" })).message).toContain(
      "authenticated",
    )
    expect(data.connections).toEqual(["/mcp/alpha/connect", "/mcp/alpha/auth/authenticate"])
    expect(data.writes).toEqual([])
  })
})
