import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, type Scope } from "effect"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { TaskPermission } from "../src/permission/task"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { TeamStore } from "../src/team-store"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TaskTool } from "../src/tool/task"
import { Tool } from "../src/tool/tool"
import { tmpdir } from "./fixture/tmpdir"
import { location } from "./fixture/location"
import { settleTool, toolDefinitions, toolIdentity } from "./lib/tool"

const allow: PermissionV2.Ruleset = [{ action: "*", resource: "*", effect: "allow" }]
const parentAgent = AgentV2.ID.make("parent-role")

function fixture(directory: string) {
  const services = Effect.gen(function* () {
    const database = yield* Database.Service
    const agents = yield* AgentV2.Service
    const registry = yield* ToolRegistry.Service
    const sessions = yield* SessionStore.Service
    const teams = yield* TeamStore.Service
    const sessionID = SessionSchema.ID.create()
    yield* database.db.insert(ProjectTable).values({
      id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [],
    }).onConflictDoNothing().run()
    yield* database.db.insert(SessionTable).values({
      id: sessionID, project_id: Project.ID.global, directory, slug: "parent",
      title: "Parent", version: "test", agent: parentAgent,
    }).run()
    yield* agents.transform((draft) => {
      for (const id of [parentAgent, AgentV2.ID.make("general"), AgentV2.ID.make("custom-review")])
        draft.update(id, (agent) => { agent.permissions = [...allow] })
    })
    yield* sessions.setPermissions!(sessionID, [])
    const spawned: Tool.SpawnInput[] = []
    const spawnAgent = (input: Tool.SpawnInput) => Effect.sync(() => {
      spawned.push(input)
      return {
        status: "async_launched" as const, ordinary: true as const,
        taskID: "task_context_test", agentId: "ses_context_child", description: input.description,
        prompt: input.prompt, outputFile: "task:task_context_test", canReadOutputFile: false,
      }
    })
    const call = (type?: string, extra: Record<string, unknown> = {}) => settleTool(registry, {
      sessionID, ...toolIdentity, agent: parentAgent, spawnAgent,
      call: { type: "tool-call", id: "task-context", name: "Task", input: {
        prompt: "Inspect the parser and report its entry point", description: "Inspect parser",
        ...(type === undefined ? {} : { subagent_type: type }), ...extra,
      } },
    })
    return { agents, registry, sessions, teams, sessionID, spawned, call, db: database.db }
  })
  const layer = AppNodeBuilder.build(LayerNode.group([
    AgentV2.node, Database.node, PermissionV2.node, SessionStore.node, TeamStore.node, ToolRegistry.node, TaskTool.node,
  ]), [
    [Database.node, Database.layerFromPath(":memory:")],
    [Location.node, Layer.succeed(Location.Service, location(Location.Ref.make({ directory: AbsolutePath.make(directory) })))],
    [Global.node, Global.layerWith({ data: directory, config: path.join(directory, "config") })],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
  ])
  return <A, E>(body: (ctx: Effect.Success<typeof services>) => Effect.Effect<A, E, Scope.Scope>) =>
    services.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(layer), Effect.runPromise)
}

describe("Task context selection", () => {
  for (const type of [undefined, "general", "custom-review"]) {
    test(`${type ?? "omitted type"} starts fresh with its selected agent identity`, async () => {
      await using directory = await tmpdir()
      await fixture(directory.path)((ctx) => Effect.gen(function* () {
        const result = yield* ctx.call(type)
        expect(result.result.type).toBe("text")
        expect(ctx.spawned).toHaveLength(1)
        expect(ctx.spawned[0]).toMatchObject({ agent: type ?? "general", contextMode: "fresh", sourceAgent: parentAgent })
        const snapshot = TaskPermission.decode(ctx.spawned[0]!.authorization!.snapshot).valueOrUndefined
        expect(snapshot?.parentAgent).toBe(parentAgent)
        expect(snapshot?.childAgent).toBe(type ?? "general")
      }))
    })
  }

  test("explicit fork uses the real parent role without a configurable fork agent", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      expect(yield* ctx.agents.get(AgentV2.ID.make("fork"))).toBeUndefined()
      const result = yield* ctx.call("fork")
      expect(result.result.type).toBe("text")
      expect(ctx.spawned).toHaveLength(1)
      expect(ctx.spawned[0]).toMatchObject({ agent: parentAgent, contextMode: "fork", sourceAgent: parentAgent })
      expect(ctx.spawned[0]!.model).toBeUndefined()
      const snapshot = TaskPermission.decode(ctx.spawned[0]!.authorization!.snapshot).valueOrUndefined
      expect(snapshot?.childAgent).toBe(parentAgent)
      expect(snapshot?.principals.every((principal) => principal.agent === parentAgent)).toBe(true)
    }))
  })

  for (const resource of ["fork", "*", parentAgent]) {
    test(`fork cannot bypass Task(${resource}) deny`, async () => {
      await using directory = await tmpdir()
      await fixture(directory.path)((ctx) => Effect.gen(function* () {
        yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => {
          agent.permissions = [...allow, { action: "task", resource, effect: "deny" }]
        }))
        const result = yield* ctx.call("fork")
        expect(result.result.type).toBe("error")
        expect(result.result.value).not.toContain("not found")
        expect(ctx.spawned).toEqual([])
      }))
    })
  }

  for (const scope of ["staticWorkflow", "dynamicWorkflow", "team"] as const) {
    test(`${scope} keeps its existing named Task context routing`, async () => {
      await using directory = await tmpdir()
      await fixture(directory.path)((ctx) => Effect.gen(function* () {
        if (scope === "team") yield* ctx.teams.create({
          name: "context-test", leadAgentId: "team-lead@context-test", leadSessionID: ctx.sessionID,
          leadAgentType: parentAgent, cwd: directory.path,
        })
        if (scope !== "team") yield* ctx.db.update(SessionTable).set({ metadata: { [scope]: {} } }).run()
        const result = yield* ctx.call("general")
        expect(result.result.type).toBe("text")
        expect(ctx.spawned).toHaveLength(1)
        expect(ctx.spawned[0]!.agent).toBe(AgentV2.ID.make("general"))
        expect(ctx.spawned[0]!.contextMode).toBeUndefined()
        expect(ctx.spawned[0]!.authorization).toBeUndefined()
        const fork = yield* ctx.call("fork")
        expect(fork.result.type).toBe("error")
        expect(ctx.spawned).toHaveLength(1)
      }))
    })
  }

  test("the actual tool schema describes explicit fork and rejects an invented fork boolean", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      const definition = (yield* toolDefinitions(ctx.registry)).find((tool) => tool.name === "Task")!
      expect(definition.description).toContain('subagent_type: "fork"')
      expect(definition.description).toContain("fresh context")
      expect(definition.description).toContain("full conversation history")
      expect(JSON.stringify(definition.inputSchema)).toContain("fork")
      const result = yield* ctx.call("general", { fork: true })
      expect(result.result.type).toBe("error")
      expect(result.result.value).toContain("Invalid tool input")
      expect(ctx.spawned).toEqual([])
    }))
  })
})
