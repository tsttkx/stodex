import { describe, expect, test } from "bun:test"
import path from "node:path"
import { loadClaudeMcpConfig } from "../../../src/cli/claude-mcp-config"
import { tmpdir } from "../../fixture/fixture"

describe("Claude --mcp-config", () => {
  test("preserves the complete environment fallback in every expanded field", async () => {
    await using directory = await tmpdir()
    const fallback = "${STODEX_MCP_REVIEW_UNSET_20261003:-first:-rest}"
    const result = await loadClaudeMcpConfig(
      [
        JSON.stringify({
          mcpServers: {
            local: { command: fallback, args: [fallback], env: { VALUE: fallback } },
            remote: { type: "http", url: `https://example.test/${fallback}`, headers: { "X-Value": fallback } },
            socket: { type: "ws", url: `wss://example.test/${fallback}` },
          },
        }),
      ],
      directory.path,
    )
    expect(result.errors).toEqual([])
    expect(result.servers.local).toMatchObject({
      command: ["first:-rest", "first:-rest"],
      environment: { VALUE: "first:-rest" },
    })
    expect(result.servers.remote).toMatchObject({
      url: "https://example.test/first:-rest",
      headers: { "X-Value": "first:-rest" },
    })
    expect(result.servers.socket).toMatchObject({ url: "wss://example.test/first:-rest" })
  })

  test("preserves an explicit OAuth disable setting", async () => {
    await using directory = await tmpdir()
    const result = await loadClaudeMcpConfig(
      [
        JSON.stringify({
          mcpServers: {
            remote: { type: "http", url: "https://example.test/mcp", oauth: false },
          },
        }),
      ],
      directory.path,
    )
    expect(result.errors).toEqual([])
    expect(result.servers.remote).toMatchObject({ type: "remote", oauth: false })
  })

  test("keeps prototype-named servers as own entries across ordered overrides", async () => {
    await using directory = await tmpdir()
    const result = await loadClaudeMcpConfig(
      [
        '{"mcpServers":{"__proto__":{"command":"first"},"constructor":{"command":"constructor-server"}}}',
        '{"mcpServers":{"__proto__":{"command":"second"}}}',
      ],
      directory.path,
    )
    expect(result.errors).toEqual([])
    expect(Object.keys(result.servers).sort()).toEqual(["__proto__", "constructor"])
    expect(result.servers.__proto__).toMatchObject({ type: "local", command: ["second"] })
    expect(Object.hasOwn(result.servers, "type")).toBe(false)
    expect("type" in result.servers).toBe(false)
  })

  test("loads JSON strings and files in order with later servers overriding earlier ones", async () => {
    await using directory = await tmpdir()
    const file = path.join(directory.path, "mcp.json")
    await Bun.write(
      file,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "second", args: ["${NOT_SET:-fallback}"] },
          remote: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer ${NOT_SET:-token}" },
            headersHelper: "${NOT_SET:-helper-command}",
            oauth: {
              clientId: "client",
              callbackPort: 3210,
              authServerMetadataUrl: "https://auth.example.test/.well-known/oauth-authorization-server",
            },
          },
          socket: {
            type: "ws",
            url: "wss://example.test/mcp",
            headers: { "X-Static": "value" },
            headersHelper: "helper-command",
          },
        },
      }),
    )

    expect(
      await loadClaudeMcpConfig(
        [JSON.stringify({ mcpServers: { alpha: { command: "first" } } }), file],
        directory.path,
      ),
    ).toEqual({
      servers: {
        alpha: { type: "local", command: ["second", "fallback"], environment: undefined },
        remote: {
          type: "remote",
          transport: "http",
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer token" },
          headersHelper: "${NOT_SET:-helper-command}",
          oauth: {
            clientId: "client",
            callbackPort: 3210,
            authServerMetadataUrl: "https://auth.example.test/.well-known/oauth-authorization-server",
          },
        },
        socket: {
          type: "websocket",
          url: "wss://example.test/mcp",
          headers: { "X-Static": "value" },
          headersHelper: "helper-command",
        },
      },
      errors: [],
    })
  })

  test("collects validation failures from every supplied config", async () => {
    await using directory = await tmpdir()
    expect(
      await loadClaudeMcpConfig(
        [
          JSON.stringify({ mcpServers: { first: { type: "stdio", command: "" } } }),
          JSON.stringify({ mcpServers: { second: { type: "http", url: 42 } } }),
        ],
        directory.path,
      ),
    ).toEqual({
      servers: {},
      errors: [
        "mcpServers.first: Does not adhere to MCP server configuration schema",
        "mcpServers.second: Does not adhere to MCP server configuration schema",
      ],
    })
  })

  test("rejects insecure configured OAuth metadata URLs", async () => {
    await using directory = await tmpdir()
    expect(
      await loadClaudeMcpConfig(
        [
          JSON.stringify({
            mcpServers: {
              remote: {
                type: "http",
                url: "https://example.test/mcp",
                oauth: { authServerMetadataUrl: "http://auth.example.test/metadata" },
              },
            },
          }),
        ],
        directory.path,
      ),
    ).toEqual({
      servers: {},
      errors: ["mcpServers.remote: Does not adhere to MCP server configuration schema"],
    })
  })
})
