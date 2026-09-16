import path from "node:path"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { ConfigMCP } from "@opencode-ai/core/config/mcp"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "../../src/config/config"
import { MCP } from "../../src/mcp"
import { McpPolicy } from "../../src/mcp/policy"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([MCP.node, Config.node])))
const stdio = path.join(import.meta.dir, "../fixture/mcp-agent-stdio.ts")

it.instance(
  "managed MCP command allowlist and denylist constrain explicit inline definitions under strict parent scope",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const instance = yield* TestInstance
      const starts = path.join(instance.directory, "starts")
      const server = {
        type: "local" as const,
        command: [process.execPath, stdio],
        environment: { MCP_AGENT_STARTS: starts },
      }
      yield* mcp.configureSession("parent", {}, true)
      const statuses = yield* mcp.configureSession(
        "child",
        {
          "allowed-label": { ...server, command: [...server.command, "altered"] },
          renamed: server,
          denied: server,
        },
        false,
        { parentID: "parent", source: "inline" },
      )
      expect(statuses["allowed-label"]).toMatchObject({
        status: "failed",
        error: expect.stringContaining("allowedMcpServers"),
      })
      expect(statuses.denied).toMatchObject({ status: "failed", error: expect.stringContaining("deniedMcpServers") })
      expect(statuses.renamed).toEqual({ status: "connected" })
      expect(Object.keys(yield* mcp.tools("child"))).toEqual(["renamed_probe"])
      expect(
        yield* Effect.promise(() =>
          Bun.file(starts)
            .text()
            .then((text) => text.trim().split("\n").length),
        ),
      ).toBe(1)
      expect(Object.keys(yield* mcp.tools("parent"))).toEqual([])
      yield* mcp.releaseSession("child")
      yield* mcp.releaseSession("parent")
    }),
  {
    config: {
      allowedMcpServers: [{ serverName: "allowed-label" }, { serverCommand: [process.execPath, stdio] }],
      deniedMcpServers: [{ serverName: "denied" }],
    },
  },
  25_000,
)

it.instance(
  "only the OS-managed source can lock the allowlist and user denies still apply",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const config = yield* Config.Service
      const instance = yield* TestInstance
      const directory = path.join(instance.directory, "managed")
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = process.env.OPENCODE_TEST_MANAGED_CONFIG_DIR
          process.env.OPENCODE_TEST_MANAGED_CONFIG_DIR = directory
          return saved
        }),
        (saved) =>
          Effect.sync(() => {
            if (saved === undefined) delete process.env.OPENCODE_TEST_MANAGED_CONFIG_DIR
            else process.env.OPENCODE_TEST_MANAGED_CONFIG_DIR = saved
          }),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "stodex.json"),
          JSON.stringify({
            allowManagedMcpServersOnly: true,
            allowedMcpServers: [{ serverName: "allowed" }, { serverName: "denied" }],
          }),
        ),
      )
      const policy = yield* config.get()
      expect(policy.allowManagedMcpServersOnly).toBe(true)
      expect(policy.allowedMcpServers).toEqual([{ serverName: "allowed" }, { serverName: "denied" }])
      expect(policy.deniedMcpServers).toContainEqual({ serverName: "denied" })
      const starts = path.join(instance.directory, "starts")
      const server = {
        type: "local" as const,
        command: [process.execPath, stdio],
        environment: { MCP_AGENT_STARTS: starts },
      }
      const statuses = yield* mcp.configureSession(
        "definition",
        { allowed: server, denied: server, project: server },
        false,
        { source: "inline" },
      )
      expect(statuses.allowed).toEqual({ status: "connected" })
      expect(statuses.denied).toMatchObject({ status: "failed", error: expect.stringContaining("deniedMcpServers") })
      expect(statuses.project).toMatchObject({ status: "failed", error: expect.stringContaining("allowedMcpServers") })
      expect(
        yield* Effect.promise(() =>
          Bun.file(starts)
            .text()
            .then((text) => text.trim().split("\n").length),
        ),
      ).toBe(1)
      yield* mcp.releaseSession("definition")
    }),
  {
    config: {
      allowManagedMcpServersOnly: false,
      allowedMcpServers: [{ serverName: "project" }],
      deniedMcpServers: [{ serverName: "denied" }],
    },
  },
  25_000,
)

it.instance(
  "an empty MCP allowlist blocks remote network access and cannot be bypassed by a claimed managed definition",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const config = yield* Config.Service
      expect((yield* config.get()).allowManagedMcpServersOnly).toBeUndefined()
      const contacts: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
              contacts.push(request.url)
              return new Response("must not connect", { status: 500 })
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      )
      const statuses = yield* mcp.configureSession(
        "claimed-managed",
        { remote: { type: "remote", url: `http://127.0.0.1:${server.port}/mcp`, oauth: false } },
        false,
        { source: "managed" },
      )
      expect(statuses.remote).toMatchObject({ status: "failed", error: expect.stringContaining("allowedMcpServers") })
      expect(contacts).toEqual([])
      expect(Object.keys(yield* mcp.tools("claimed-managed"))).toEqual([])
      yield* mcp.releaseSession("claimed-managed")
    }),
  { config: { allowManagedMcpServersOnly: true, allowedMcpServers: [] } },
  15_000,
)

test("MCP policy matches exact commands and normalized URL boundaries with deny precedence", () => {
  const remote = { type: "remote" as const, url: "https://MCP.Example.test./Allowed/path" }
  expect(
    McpPolicy.blocked("service", remote, { allowedMcpServers: [{ serverUrl: "https://mcp.example.test/Allowed/*" }] }),
  ).toBeUndefined()
  expect(
    McpPolicy.blocked("service", remote, { allowedMcpServers: [{ serverUrl: "https://mcp.example.test/allowed/*" }] }),
  ).toContain("allowedMcpServers")
  expect(
    McpPolicy.blocked("service", remote, {
      allowedMcpServers: [{ serverName: "service" }, { serverUrl: "https://other.test/*" }],
    }),
  ).toContain("allowedMcpServers")
  expect(
    McpPolicy.blocked("service", remote, {
      allowedMcpServers: [{ serverUrl: "https://mcp.example.test" }],
      deniedMcpServers: [{ serverUrl: "*://*.example.test/Allowed/*" }],
    }),
  ).toContain("deniedMcpServers")
  expect(McpPolicy.blocked("service", remote, { allowedMcpServers: [{ serverName: "ser*" }] })).toContain(
    "allowedMcpServers",
  )
  expect(
    McpPolicy.blocked(
      "service",
      { ...remote, url: "https://mcp.example.test/Allowed/../private" },
      {
        allowedMcpServers: [{ serverUrl: "https://mcp.example.test/Allowed/*" }],
      },
    ),
  ).toContain("allowedMcpServers")
  expect(
    McpPolicy.blocked("service", remote, {
      allowedMcpServers: [{ serverUrl: "https://${STODEX_MCP_POLICY_UNSET:-mcp.example.test}/Allowed/*" }],
    }),
  ).toBeUndefined()
  expect(
    McpPolicy.blocked("service", remote, {
      allowedMcpServers: [{ serverUrl: "https://${STODEX_MCP_POLICY_UNSET:-*}.example.test/*" }],
    }),
  ).toContain("allowedMcpServers")
  expect(
    McpPolicy.blocked("service", remote, {
      deniedMcpServers: [{ serverUrl: "https://${STODEX_MCP_POLICY_UNSET:-*}.example.test/*" }],
    }),
  ).toContain("deniedMcpServers")
  expect(
    McpPolicy.blocked("service", remote, {
      allowedMcpServers: [{ serverUrl: "https://mcp.example.test/${STODEX_MCP_POLICY_UNSET:-Allowed/../*}" }],
    }),
  ).toContain("allowedMcpServers")
  expect(
    Schema.decodeUnknownOption(ConfigMCP.PolicyEntry)({ serverName: "service", serverCommand: ["different"] })._tag,
  ).toBe("None")
})
