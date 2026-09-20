import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionMessage } from "../src/session/message"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SubagentPolicy } from "../src/session/subagent-policy"
import { TeamStore } from "../src/team-store"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TaskTool } from "../src/tool/task"
import { Tool } from "../src/tool/tool"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool } from "./lib/tool"

describe("Task branch authorization", () => {
  test.each(["ordinary", "static", "dynamic", "team"] as const)("%s keeps its own launch boundary", async (mode) => {
    await using tmp = await tmpdir()
    const requests: PermissionV2.AssertInput[] = []
    const layer = AppNodeBuilder.build(
      LayerNode.group([Database.node, AgentV2.node, TeamStore.node, ToolRegistry.node, TaskTool.node]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(tmp.path) })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          PermissionV2.node,
          Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: (input) => Effect.sync(() => requests.push(input)),
              ask: () => Effect.die("unused"),
              reply: () => Effect.die("unused"),
              get: () => Effect.die("unused"),
              forSession: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
            }),
          ),
        ],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const agents = yield* AgentV2.Service
        const teams = yield* TeamStore.Service
        const registry = yield* ToolRegistry.Service
        yield* agents.transform((draft) =>
          draft.update(AgentV2.ID.make("general"), (agent) => {
            agent.mode = "subagent"
          }),
        )
        const sessionID = SessionSchema.ID.create()
        yield* database.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make(tmp.path), sandboxes: [] })
          .onConflictDoNothing()
          .run()
        yield* database.db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "parent",
            directory: tmp.path,
            title: "Parent",
            version: "test",
            metadata: mode === "static" ? { staticWorkflow: {} } : mode === "dynamic" ? { dynamicWorkflow: {} } : {},
          })
          .run()
        if (mode === "team")
          yield* teams.create({
            name: "test-team",
            leadAgentId: "team-lead",
            leadSessionID: sessionID,
            leadAgentType: "build",
            cwd: tmp.path,
          })
        const spawned: Tool.SpawnInput[] = []
        const result = yield* settleTool(registry, {
          sessionID,
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.create(),
          subagentPolicy: SubagentPolicy.resolve(mode === "team", {
            STODEX_EXPERIMENTAL_AGENT_TEAMS: mode === "team" ? "1" : "0",
            STODEX_FORK_SUBAGENT: "0",
          }),
          spawnAgent: (input) =>
            Effect.sync(() => {
              spawned.push(input)
              return {
                status: "async_launched" as const,
                taskID: "legacy-task",
                agentId: "legacy-agent",
                description: input.description,
                prompt: input.prompt,
                outputFile: "task:legacy-task",
              }
            }),
          call: {
            type: "tool-call",
            id: "launch",
            name: "Task",
            input: {
              prompt: "Inspect parser",
              description: "Inspect parser",
              subagent_type: "general",
              ...(mode === "team" ? { name: "parser-teammate" } : {}),
              run_in_background: true,
            },
          },
        })
        if (mode === "ordinary") {
          expect(result.result).toEqual({ type: "error", value: "Ordinary agent task authorization is unavailable" })
          expect(spawned).toHaveLength(0)
          expect(requests).toHaveLength(0)
          return
        }
        expect(spawned).toHaveLength(1)
        expect(spawned[0]?.authorization).toBeUndefined()
        expect(spawned[0]?.teammate).toBe(mode === "team")
        expect(requests).toHaveLength(1)
        expect(result.result).toEqual({
          type: "text",
          value: expect.stringContaining("Briefly tell the user what you launched and end your response"),
        })
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })
})
