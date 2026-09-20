import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema, type Scope } from "effect"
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
import { SubagentPolicy } from "../src/session/subagent-policy"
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

function fixture(directory: string, policy = SubagentPolicy.resolve(false, {})) {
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
    const call = (type?: string, extra: Record<string, unknown> = {}, output?: Tool.SpawnResult) => settleTool(registry, {
      sessionID, ...toolIdentity, agent: parentAgent,
      subagentPolicy: policy,
      spawnAgent: output === undefined ? spawnAgent : () => Effect.succeed(output),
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
  test("official defaults and positive overrides are resolved independently of daemon stdin", () => {
    expect(SubagentPolicy.resolve(true, {})).toEqual({
      interactive: true,
      forkMode: true,
      backgroundDisabled: false,
      teamsEnabled: false,
      maxDepth: 3,
      maxConcurrent: 20,
    })
    expect(SubagentPolicy.resolve(false, {})).toMatchObject({ interactive: false, forkMode: false })
    expect(SubagentPolicy.resolve(false, { CLAUDE_CODE_FORK_SUBAGENT: "1", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2", CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "7" }))
      .toMatchObject({ forkMode: true, maxDepth: 2, maxConcurrent: 7 })
    for (const value of ["0", "-1", "1.5", "NaN", "Infinity", ""]) expect(SubagentPolicy.resolve(true, {
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: value, CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: value,
    })).toMatchObject({ maxDepth: 3, maxConcurrent: 20 })
  })

  for (const mode of ["interactive", "headless", "disabled", "headless-disabled"] as const) {
    test(`${mode} uses its advertised Agent schema and actual scheduling decision`, async () => {
      await using directory = await tmpdir()
      const policy = SubagentPolicy.resolve(!mode.startsWith("headless"), mode.endsWith("disabled") ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } : {})
      await fixture(directory.path, policy)((ctx) => Effect.gen(function* () {
        const materialized = SubagentPolicy.tools(yield* ctx.registry.materialize(), {
          policy, depth: 0, child: false, fork: false, background: false, plan: false,
        })
        expect(JSON.stringify(materialized.definitions.find((tool) => tool.name === "Task")!.inputSchema).includes("run_in_background"))
          .toBe(mode === "headless")
        expect((yield* ctx.call("general")).result.type).toBe("text")
        expect(ctx.spawned[0]!.runInBackground).toBe(mode === "interactive")
        const explicit = yield* ctx.call("general", { run_in_background: true })
        expect(explicit.result.type).toBe(mode === "headless" ? "text" : "error")
        if (mode === "headless") expect(ctx.spawned[1]!.runInBackground).toBe(true)
        yield* ctx.agents.transform((draft) => draft.update(AgentV2.ID.make("general"), (agent) => { agent.background = true }))
        expect((yield* ctx.call("general")).result.type).toBe("text")
        expect(ctx.spawned.at(-1)!.runInBackground).toBe(!mode.endsWith("disabled"))
        if (mode === "headless") {
          expect((yield* ctx.call("fork")).result.value).toContain("Fork mode is disabled")
          expect((yield* ctx.call("general", { run_in_background: false })).result.type).toBe("text")
          expect(ctx.spawned.at(-1)!.runInBackground).toBe(true)
        }
      }))
    })
  }

  test("ordinary tool pools enforce depth and background restrictions while preserving MCP and fork prefixes", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      const names = ["Read", "TaskOutput", "TaskStop", "SendMessage", "TaskCreate", "TaskList", "AskUserQuestion", "Workflow", "EnterPlanMode", "ExitPlanMode", "mcp__test__query"]
      const called: string[] = []
      yield* ctx.registry.register(Object.fromEntries(names.map((name) => [name, Tool.make({
        description: name, input: Schema.Struct({}), output: Schema.String, isMcp: name.startsWith("mcp__"),
        execute: () => Effect.sync(() => { called.push(name); return name }),
      })])))
      const materialized = yield* ctx.registry.materialize()
      const policy = SubagentPolicy.resolve(true, {})
      for (const background of [false, true]) for (const depth of [1, 3]) {
        const effective = SubagentPolicy.tools(materialized, { policy, depth, child: true, fork: false, background, plan: false })
        const visible = effective.definitions.map((tool) => tool.name)
        for (const name of ["Read", "TaskStop", "SendMessage", "mcp__test__query"]) expect(visible).toContain(name)
        for (const name of ["TaskOutput", "AskUserQuestion", "Workflow", "EnterPlanMode", "ExitPlanMode"]) expect(visible).not.toContain(name)
        expect(visible.includes("Task")).toBe(depth < 3)
        expect(visible.includes("TaskCreate")).toBe(!background)
        expect(visible.includes("TaskList")).toBe(!background)
        const denied = yield* effective.settle({ sessionID: ctx.sessionID, ...toolIdentity, call: { type: "tool-call", id: "forbidden-output", name: "TaskOutput", input: {} } })
        expect(denied.result.type).toBe("error")
      }
      expect(called).toEqual([])
      const plan = SubagentPolicy.tools(materialized, { policy, depth: 1, child: true, fork: false, background: true, plan: true })
      expect(plan.definitions.map((tool) => tool.name)).toContain("ExitPlanMode")
      const fork = SubagentPolicy.tools(materialized, { policy, depth: 3, child: true, fork: true, background: true, plan: false })
      expect(fork).toBe(materialized)
    }))
  })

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
    await fixture(directory.path, SubagentPolicy.resolve(true, {}))((ctx) => Effect.gen(function* () {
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

  test("a fork keeps ordinary Task access but cannot spawn another fork", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      const transcript: SessionStore.ForkTranscript = {
        contextMode: "fork", agent: parentAgent, querySource: "agent:builtin:general",
        messages: [], systemPrompt: [], userContext: {}, systemContext: {},
        promptCacheKey: "fork-parent", contentReplacements: [], toolNames: ["Task"],
      }
      yield* ctx.db.update(SessionTable).set({ metadata: { forkTranscript: transcript } }).run()
      const fork = yield* ctx.call("fork")
      expect(fork.result).toEqual({ type: "error", value: "A fork cannot spawn another fork" })
      expect(ctx.spawned).toEqual([])
      const fresh = yield* ctx.call("general")
      expect(fresh.result.type).toBe("text")
      expect(ctx.spawned).toHaveLength(1)
      expect(ctx.spawned[0]!.contextMode).toBe("fresh")
    }))
  })

  for (const resource of ["fork", "*", parentAgent]) {
    test(`fork cannot bypass Task(${resource}) deny`, async () => {
      await using directory = await tmpdir()
      await fixture(directory.path, SubagentPolicy.resolve(true, {}))((ctx) => Effect.gen(function* () {
        yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => {
          agent.permissions = [...allow, { action: "task", resource, effect: "deny" }]
        }))
        const result = yield* ctx.call("fork")
        expect(result.result.type).toBe("error")
        expect(result.result.value).not.toContain("not found")
        expect(result.result.value).not.toContain("Fork mode is disabled")
        expect(ctx.spawned).toEqual([])
      }))
    })
  }

  for (const scope of ["staticWorkflow", "dynamicWorkflow"] as const) {
    test(`${scope} keeps its existing named Task context routing`, async () => {
      await using directory = await tmpdir()
      await fixture(directory.path)((ctx) =>
        Effect.gen(function* () { yield* ctx.db.update(SessionTable).set({ metadata: { [scope]: {} } }).run()
          const result = yield* ctx.call("general")
          expect(result.result.type).toBe("text")
          expect(ctx.spawned).toHaveLength(1)
        expect(ctx.spawned[0]!.agent).toBe(AgentV2.ID.make("general"))
        expect(ctx.spawned[0]!.contextMode).toBeUndefined()
        expect(ctx.spawned[0]!.authorization).toBeUndefined()
          const fork = yield* ctx.call("fork")
        expect(fork.result.type).toBe("error")
          expect(ctx.spawned).toHaveLength(1)
        }),
      )
    })
  }

  test("an existing Team Lead launches unnamed General and Fork through ordinary task authorization", async () => {
    await using directory = await tmpdir()
    await fixture(
      directory.path,
      SubagentPolicy.resolve(true, { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" }),
    )((ctx) =>
      Effect.gen(function* () { yield* ctx.teams.create({
          name: "context-test", leadAgentId: "team-lead@context-test", leadSessionID: ctx.sessionID,
          leadAgentType: parentAgent, cwd: directory.path,
        })
        for (const type of ["general", "fork"] as const) {
        const result = yield* ctx.call(type)
          expect(result.result.type).toBe("text")
          const childAgent = type === "fork" ? parentAgent : AgentV2.ID.make("general")
          const spawned = ctx.spawned.at(-1)!
          expect(spawned).toMatchObject({
            agent: childAgent,
            sourceAgent: parentAgent,
            contextMode: type === "fork" ? "fork" : "fresh",
            teammate: false,
          })
          expect(spawned.name).toBeUndefined()
          expect(TaskPermission.decode(spawned.authorization!.snapshot).valueOrUndefined).toMatchObject({
            parentAgent,
            childAgent,
          })
        }
        expect(ctx.spawned).toHaveLength(2)
        expect((yield* ctx.teams.findBySession(ctx.sessionID))?.members).toHaveLength(1)
      }),
    )
  })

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

  test("the provider-visible Task contract uses Claude foreground, background, and continuation guidance", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      const definition = (yield* toolDefinitions(ctx.registry)).find((tool) => tool.name === "Task")!
      expect(definition.description).toContain("Run agents in the background by default")
      expect(definition.description).toContain("Use foreground when you need the agent's results before you can proceed")
      expect(definition.description).toContain("do NOT sleep, poll, or proactively check on its progress")
      expect(definition.description).toContain("send a text message back to the user with a concise summary of the result")
      expect(definition.description).toContain("must not spend its final response proposing a plan")
      expect(definition.description).toContain("use SendMessage with the agent's ID or name as the to field")
      expect(definition.description).toContain("The agent resumes with its full context preserved")
      expect(definition.description).toContain("Task accepts run_in_background, never background")
      expect(definition.description).toContain("TaskStop accepts task_id; Task does not")
      expect(definition.description).not.toContain("TaskOutput")
      const schema = JSON.stringify(definition.inputSchema)
      expect(schema).toContain("Use the exact field name run_in_background; background is not a supported alias")
      expect(schema).toContain("Makes it addressable via SendMessage({to: name}) while running.")
      const result = yield* ctx.call("general")
      expect(result.result.type).toBe("text")
      expect(ctx.spawned[0]!.runInBackground).toBe(false)
    }))
  })

  for (const ordinary of [true, false]) {
    for (const text of ["Found the parser entry point", ""]) {
      test(`${ordinary ? "ordinary" : "Team/Workflow"} completed output ${text ? "with a result" : "without content"} preserves its continuation boundary`, async () => {
        await using directory = await tmpdir()
        await fixture(directory.path)((ctx) => Effect.gen(function* () {
          const result = yield* ctx.call("general", {}, {
            status: "completed", ordinary: ordinary ? true : undefined, taskID: "task_completed", agentId: "ses_completed",
            prompt: "Inspect parser", content: text ? [{ type: "text", text }] : [],
            totalToolUseCount: 2, totalDurationMs: 250, totalTokens: 19,
            usage: {
              input_tokens: 12, output_tokens: 7, cache_creation_input_tokens: null,
              cache_read_input_tokens: null, server_tool_use: null, service_tier: null, cache_creation: null,
            },
            output: text,
          })
          expect(result.result).toEqual({
            type: "text",
            value: (text || "(Subagent completed but returned no output.)") + (ordinary
              ? "\nagentId: ses_completed (use SendMessage with to: 'ses_completed' to continue this agent)\n<usage>total_tokens: 19\ntool_uses: 2\nduration_ms: 250</usage>"
              : ""),
          })
        }))
      })
    }
  }

  test("Team/Workflow background output retains its existing notification instructions", async () => {
    await using directory = await tmpdir()
    await fixture(directory.path)((ctx) => Effect.gen(function* () {
      const result = yield* ctx.call("general", { name: "parser-review", run_in_background: true }, {
        status: "async_launched", taskID: "task_workflow", agentId: "ses_workflow_child",
        description: "Inspect parser", prompt: "Inspect the parser", outputFile: "task:task_workflow",
      })
      expect(result.result.type).toBe("text")
      expect(result.result.value).toContain('Agent "parser-review" launched successfully.')
      expect(result.result.value).toContain("You will be notified automatically when it completes")
      expect(result.result.value).toContain("Briefly tell the user what you launched and end your response")
    }))
  })
})
