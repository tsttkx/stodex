import { describe, expect, test } from "bun:test"
import path from "node:path"
import { loadClaudeMcpConfig } from "../../../src/cli/claude-mcp-config"
import { tmpdir } from "../../fixture/fixture"

describe("Claude --mcp-config", () => {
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
