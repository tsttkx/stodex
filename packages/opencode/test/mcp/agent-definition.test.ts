import path from "node:path"
import { expect } from "bun:test"
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Fiber, Layer } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { MCPTools } from "@opencode-ai/core/mcp-tools"
import { QuestionV2 } from "@opencode-ai/core/question"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { AgentDefinition } from "@opencode-ai/core/session/agent-definition"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { MCP } from "../../src/mcp"
import { MCPInstructionsAdapter } from "../../src/mcp/instructions-adapter"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(MCP.node))
const stdio = path.join(import.meta.dir, "../fixture/mcp-agent-stdio.ts")

it.instance(
  "agent inline MCP stays child scoped, deduplicates, matches official aliases, and releases only owned clients",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const instance = yield* TestInstance
      const starts = path.join(instance.directory, "starts")
      yield* mcp.add("shared", { type: "local", command: [process.execPath, stdio] })
      const parentClient = (yield* mcp.clients()).shared
      const layer = AppNodeBuilder.build(LayerNode.group([SessionV2.node, ToolRegistry.node, MCPTools.node]), [
        [MCPTools.node, MCPInstructionsAdapter.toolsNode({ mcp })],
        [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(instance.directory) }))],
        [SessionExecution.node, SessionExecutionLocal.node],
        [
          Global.node,
          Global.layerWith({
            config: path.join(instance.directory, "config"),
            data: path.join(instance.directory, "data"),
          }),
        ],
      ])
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const tools = yield* MCPTools.Service
        const registry = yield* ToolRegistry.Service
        const parent = yield* sessions.create({
          location: { directory: AbsolutePath.make(instance.directory) },
          agent: AgentV2.ID.make("general"),
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        const child = yield* sessions.create({
          location: parent.location,
          parentID: parent.id,
          agent: AgentV2.ID.make("general"),
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        const sibling = yield* sessions.create({
          location: parent.location,
          parentID: parent.id,
          agent: AgentV2.ID.make("general"),
        })
        const definition = {
          ...AgentV2.Info.empty(AgentV2.ID.make("probe")),
          definitionSource: { kind: "inline" as const },
          tools: ["mcp__private"],
          mcpServers: [
            "shared",
            { private: { command: process.execPath, args: [stdio], env: { MCP_AGENT_STARTS: starts } } },
          ],
        }
        yield* Effect.addFinalizer(() => tools.release!(child.id))
        const result = yield* tools.prepare!({
          sessionID: child.id,
          parentID: parent.id,
          definition,
          interactive: false,
        })
        expect(result.notices).toEqual([])
        expect(result.additionalTools).toEqual(["private_probe"])
        const first = yield* tools.list(child.id)
        yield* tools.prepare!({ sessionID: child.id, parentID: parent.id, definition, interactive: false })
        const after = yield* tools.list(child.id)
        expect(after.get("private_probe")).toBe(first.get("private_probe"))
        expect((yield* tools.list(parent.id)).has("private_probe")).toBe(false)
        expect((yield* tools.list(sibling.id)).has("private_probe")).toBe(false)
        expect((yield* mcp.clients(child.id)).shared).toBe(parentClient)
        expect((yield* Effect.promise(() => Bun.file(starts).text())).trim().split("\n")).toHaveLength(1)
        yield* Effect.addFinalizer(() => tools.release!(sibling.id))
        yield* tools.prepare!({ sessionID: sibling.id, parentID: parent.id, definition, interactive: false })
        expect((yield* tools.list(sibling.id)).get("private_probe")).not.toBe(first.get("private_probe"))
        expect((yield* tools.list(child.id)).get("private_probe")).toBe(first.get("private_probe"))
        expect((yield* mcp.clients(child.id)).private).not.toBe((yield* mcp.clients(sibling.id)).private)
        yield* tools.release!(sibling.id)
        expect((yield* mcp.status(child.id)).private?.status).toBe("connected")
        const pool = AgentDefinition.tools(yield* registry.materializeForSession(child.id), definition)
        expect(pool.definitions.map((tool) => tool.name)).toEqual(["private_probe"])
        const executed = yield* pool.settle({
          sessionID: child.id,
          agent: AgentV2.ID.make("general"),
          assistantMessageID: SessionMessage.ID.create(),
          call: { type: "tool-call", id: "probe", name: "private_probe", input: {} },
        })
        // This fixture creates session data without reserving an ordinary Task. The
        // actual tool boundary must reject that unauthorised child execution.
        expect(executed.result).toMatchObject({ type: "error" })
        const invoked = CallToolResultSchema.parse(yield* mcp.callTool(child.id, "private_probe", {}))
        expect(invoked.content.find((part) => part.type === "text")?.text).toContain(JSON.stringify(instance.directory))
        const denied = AgentDefinition.tools(yield* registry.materializeForSession(child.id), {
          ...definition,
          disallowedTools: ["mcp__private__*"],
        })
        expect(denied.definitions).toHaveLength(0)
        expect(
          (yield* denied.settle({
            sessionID: child.id,
            agent: AgentV2.ID.make("general"),
            assistantMessageID: SessionMessage.ID.create(),
            call: { type: "tool-call", id: "deny", name: "private_probe", input: {} },
          })).result.type,
        ).toBe("error")
        yield* tools.release!(child.id)
        expect((yield* tools.list(child.id)).has("private_probe")).toBe(false)
        expect((yield* mcp.clients()).shared).toBe(parentClient)
        expect(JSON.stringify(yield* mcp.callTool(parent.id, "shared_probe", {}))).toContain("pid")
      }).pipe(Effect.provide(layer))
    }),
  35_000,
)

it.instance(
  "project inline MCP requires exact source-folder trust and headless never starts unapproved processes",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const instance = yield* TestInstance
      const source = path.join(instance.directory, "nested", ".stodex", "agents", "probe.md")
      const starts = path.join(instance.directory, "unapproved-starts")
      yield* Effect.promise(() => Bun.write(source, "definition"))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(instance.directory, "config", "agent-mcp-source-trust.json"),
          JSON.stringify({
            directories: [process.platform === "win32" ? instance.directory.toLowerCase() : instance.directory],
          }),
        ),
      )
      const layer = AppNodeBuilder.build(MCPInstructionsAdapter.toolsNode({ mcp }), [
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(instance.directory) })],
        [
          Global.node,
          Global.layerWith({
            config: path.join(instance.directory, "config"),
            data: path.join(instance.directory, "data"),
          }),
        ],
      ])
      yield* Effect.gen(function* () {
        const tools = yield* MCPTools.Service
        const id = SessionV2.ID.create()
        const result = yield* tools.prepare!({
          sessionID: id,
          parentID: SessionV2.ID.create(),
          interactive: false,
          definition: {
            ...AgentV2.Info.empty(AgentV2.ID.make("probe")),
            definitionSource: { kind: "project", path: source },
            mcpServers: [{ private: { command: process.execPath, args: [stdio], env: { MCP_AGENT_STARTS: starts } } }],
          },
        })
        expect(result.notices.join(" ")).toContain("exact source folder")
        expect(result.additionalTools).toEqual([])
        expect((yield* tools.list(id)).size).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(starts).exists())).toBe(false)
        yield* tools.release!(id)
      }).pipe(Effect.provide(layer))
    }),
  25_000,
)

it.instance(
  "project source trust uses a real Question and is reused only after explicit approval",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const instance = yield* TestInstance
      const source = path.join(instance.directory, ".stodex", "agents", "probe.md")
      yield* Effect.promise(() => Bun.write(source, "definition"))
      const layer = AppNodeBuilder.build(LayerNode.group([MCPTools.node, QuestionV2.node, LocationServiceMap.node]), [
        [MCPTools.node, MCPInstructionsAdapter.toolsNode({ mcp })],
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(instance.directory) })],
        [
          Global.node,
          Global.layerWith({
            config: path.join(instance.directory, "config"),
            data: path.join(instance.directory, "data"),
          }),
        ],
      ])
      yield* Effect.gen(function* () {
        const tools = yield* MCPTools.Service
        const question = yield* QuestionV2.Service
        const definition = {
          ...AgentV2.Info.empty(AgentV2.ID.make("probe")),
          definitionSource: { kind: "project" as const, path: source },
          mcpServers: [{ private: { command: process.execPath, args: [stdio] } }],
        }
        const id = SessionV2.ID.create()
        yield* Effect.addFinalizer(() => tools.release!(id))
        const launch = yield* tools.prepare!({
          sessionID: id,
          parentID: SessionV2.ID.create(),
          definition,
          interactive: true,
        }).pipe(Effect.forkScoped)
        const pending = yield* pollWithTimeout(
          question.list().pipe(Effect.map((items) => items[0])),
          "Source trust question was not published",
        )
        expect(pending.questions[0].question).toContain(instance.directory)
        expect((yield* mcp.status(id)).private).toBeUndefined()
        yield* question.reply({ requestID: pending.id, answers: [["Trust folder"]] })
        expect((yield* Fiber.join(launch)).additionalTools).toEqual(["private_probe"])
        yield* tools.release!(id)
        const resumed = yield* tools.prepare!({
          sessionID: id,
          parentID: SessionV2.ID.create(),
          definition,
          interactive: false,
        })
        expect(resumed.additionalTools).toEqual(["private_probe"])
        expect(yield* question.list()).toEqual([])
        const nestedSource = path.join(instance.directory, "nested", ".stodex", "agents", "probe.md")
        yield* Effect.promise(() => Bun.write(nestedSource, "nested definition"))
        const rejectedID = SessionV2.ID.create()
        yield* Effect.addFinalizer(() => tools.release!(rejectedID))
        const rejected = yield* tools.prepare!({
          sessionID: rejectedID,
          parentID: SessionV2.ID.create(),
          definition: { ...definition, definitionSource: { kind: "project", path: nestedSource } },
          interactive: true,
        }).pipe(Effect.forkScoped)
        const rejection = yield* pollWithTimeout(
          question.list().pipe(Effect.map((items) => items[0])),
          "Nested folder must request its own trust",
        )
        yield* question.reply({ requestID: rejection.id, answers: [["Skip servers"]] })
        expect((yield* Fiber.join(rejected)).additionalTools).toEqual([])
        expect((yield* tools.list(rejectedID)).has("private_probe")).toBe(false)
      }).pipe(Effect.provide(layer))
    }),
  35_000,
)

it.instance(
  "child MCP inherits strict parent scope and plugin definitions cannot start inline servers",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      yield* mcp.add("global", { type: "local", command: [process.execPath, stdio] })
      yield* mcp.configureSession(
        "strict-parent",
        { allowed: { type: "local", command: [process.execPath, stdio] } },
        true,
      )
      const retained = (yield* mcp.clients("strict-parent")).allowed
      const config = { extra: { type: "local" as const, command: [process.execPath, stdio] } }
      yield* mcp.configureSession("file-child", config, false, { parentID: "strict-parent", source: "user" })
      expect(Object.keys(yield* mcp.tools("file-child"))).toEqual(["allowed_probe"])
      expect((yield* mcp.clients("file-child")).allowed).toBe(retained)
      yield* mcp.configureSession("inline-child", config, false, { parentID: "strict-parent", source: "inline" })
      expect(Object.keys(yield* mcp.tools("inline-child"))).toEqual(["allowed_probe", "extra_probe"])
      yield* mcp.configureSession("plugin-child", config, false, { parentID: "strict-parent", source: "plugin" })
      expect(Object.keys(yield* mcp.tools("plugin-child"))).toEqual(["allowed_probe"])
      yield* mcp.releaseSession("inline-child")
      expect((yield* mcp.clients("strict-parent")).allowed).toBe(retained)
      yield* mcp.releaseSession("strict-parent")
      expect(Object.keys(yield* mcp.tools("file-child"))).toEqual([])
    }),
  35_000,
)

it.instance(
  "child MCP name collisions preserve inherited canonical tools and exact tool allowlists",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const instance = yield* TestInstance
      yield* mcp.add("a_b", { type: "local", command: [process.execPath, stdio, "_probe"] })
      const parentID = SessionV2.ID.create()
      const childID = SessionV2.ID.create()
      const inherited = (yield* mcp.tools(parentID)).a_b__probe
      yield* mcp.configureSession(
        childID,
        { a: { type: "local", command: [process.execPath, stdio, "b__probe"] } },
        false,
        { parentID, source: "inline" },
      )
      const entries = Object.entries(yield* mcp.tools(childID))
      expect(entries).toHaveLength(2)
      expect(entries.find(([name]) => name === "a_b__probe")?.[1].client).toBe(inherited.client)
      const childName = entries.find(([, tool]) => tool.server === "a")![0]
      expect(childName).toMatch(/^mcp__[a-f0-9]{48}$/)
      const layer = AppNodeBuilder.build(LayerNode.group([MCPTools.node, ToolRegistry.node, LocationServiceMap.node]), [
        [MCPTools.node, MCPInstructionsAdapter.toolsNode({ mcp })],
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(instance.directory) })],
      ])
      yield* Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const pool = yield* registry.materializeForSession(childID)
        const definition = AgentV2.Info.empty(AgentV2.ID.make("probe"))
        expect(
          AgentDefinition.tools(pool, { ...definition, tools: ["mcp__a_b"] }).definitions.map((tool) => tool.name),
        ).toEqual(["a_b__probe"])
        expect(AgentDefinition.tools(pool, { ...definition, tools: ["mcp__a__b"] }).definitions).toHaveLength(0)
        expect(
          AgentDefinition.tools(pool, { ...definition, tools: ["mcp__a__b__probe"] }).definitions.map(
            (tool) => tool.name,
          ),
        ).toEqual([childName])
      }).pipe(Effect.provide(layer))
    }),
  30_000,
)
