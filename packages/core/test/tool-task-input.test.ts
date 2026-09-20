import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { AbsolutePath } from "../src/schema"
import { PermissionV2 } from "../src/permission"
import { SessionSchema } from "../src/session/schema"
import { SessionAgentTaskTable, SessionTable } from "../src/session/sql"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TaskTool } from "../src/tool/task"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

const sessionID = SessionSchema.ID.make("ses_task_input_test")

for (const name of ["Task", "task"]) {
  test(`${name} rejects unsupported recovery fields before permission or child creation`, async () => {
    await using directory = await tmpdir()
    const calls: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const agents = yield* AgentV2.Service
        yield* agents.transform((draft) =>
          draft.update(AgentV2.ID.make("general"), (agent) => {
            agent.mode = "subagent"
          }),
        )
        const registry = yield* ToolRegistry.Service
        const database = yield* Database.Service
        const sessionsBefore = yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()
        const tasksBefore = yield* database.db
          .select({ id: SessionAgentTaskTable.task_id })
          .from(SessionAgentTaskTable)
          .all()
        for (const recovery of [
          { background: true },
          { task_id: "task_msg_previous_backend" },
          { task_id: "" },
          { task_id: null },
          { resume: "ses_previous_backend" },
          { resume: true },
          { resume: false },
          { resume: null },
          { task_id: "task_msg_previous_backend", resume: true },
        ]) {
          const result = yield* settleTool(registry, {
            sessionID,
            ...toolIdentity,
            spawnAgent: () =>
              Effect.sync(() => {
                calls.push("spawn")
                return launched
              }),
            call: {
              type: "tool-call",
              id: `call_recovery_${name}`,
              name,
              input: {
                prompt: "Resume the previous backend assignment",
                description: "Continue backend",
                name: "backend-resume",
                subagent_type: "general",
                run_in_background: true,
                ...recovery,
              },
            },
          })
          expect(result.result).toEqual({ type: "error", value: expect.stringContaining("Invalid tool input") })
          expect(result.result.value).toContain("Task creates new agents")
          expect(result.result.value).toContain("use SendMessage with the agent's ID or name")
          expect(result.result.value).toContain("run_in_background (not background)")
          expect(calls).toEqual([])
        }
        expect(yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()).toEqual(sessionsBefore)
        expect(
          yield* database.db.select({ id: SessionAgentTaskTable.task_id }).from(SessionAgentTaskTable).all(),
        ).toEqual(tasksBefore)
      }).pipe(Effect.scoped, Effect.provide(fixture(directory.path, calls))),
    )
  })
}

test("Task preserves supported background creation and durable source fields", async () => {
  await using directory = await tmpdir()
  const calls: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) =>
        draft.update(AgentV2.ID.make("general"), (agent) => {
          agent.mode = "subagent"
        }),
      )
      const registry = yield* ToolRegistry.Service
      const result = yield* settleTool(registry, {
        sessionID,
        ...toolIdentity,
        spawnAgent: (input) =>
          Effect.sync(() => {
            calls.push("spawn")
            expect(input).toMatchObject({
              prompt: "Inspect the parser",
              description: "Review parser",
              name: "parser-review",
              agent: "general",
              runInBackground: true,
              toolCallID: "call_new_task",
              assistantMessageID: toolIdentity.assistantMessageID,
              sourceAgent: toolIdentity.agent,
            })
            expect(input.followupTo).toBeUndefined()
            return launched
          }),
        call: {
          type: "tool-call",
          id: "call_new_task",
          name: "Task",
          input: {
            prompt: "Inspect the parser",
            description: "Review parser",
            name: "parser-review",
            subagent_type: "general",
            run_in_background: true,
          },
        },
      })
      expect(calls).toEqual(["register", "authorize", "assert", "spawn", "clear"])
      expect(result.output?.structured).toMatchObject({
        status: "async_launched",
        taskID: launched.taskID,
        agentId: launched.agentId,
      })
    }).pipe(Effect.scoped, Effect.provide(fixture(directory.path, calls))),
  )
})

const launched = {
  status: "async_launched" as const,
  ordinary: true as const,
  taskID: "task_new_child",
  agentId: "ses_new_child",
  description: "Review parser",
  prompt: "Inspect the parser",
  outputFile: "task:task_new_child",
  canReadOutputFile: false,
}

function fixture(directory: string, calls: string[]) {
  return AppNodeBuilder.build(
    LayerNode.group([AgentV2.node, Database.node, PermissionV2.node, ToolRegistry.node, TaskTool.node]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [Location.node, Location.boundNode({ directory: AbsolutePath.make(directory) })],
      [Global.node, Global.layerWith({ data: directory, config: path.join(directory, "config") })],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      [
        PermissionV2.node,
        Layer.mock(PermissionV2.Service, {
          registerToolCall: () =>
            Effect.sync(() => {
              calls.push("register")
            }),
          clearToolCall: () =>
            Effect.sync(() => {
              calls.push("clear")
            }),
          taskAuthorization: () =>
            Effect.sync(() => {
              calls.push("authorize")
              return { snapshot: "test-task-input", current: () => Effect.succeed("test-task-input") }
            }),
          assert: () =>
            Effect.sync(() => {
              calls.push("assert")
            }),
        }),
      ],
    ],
  )
}
