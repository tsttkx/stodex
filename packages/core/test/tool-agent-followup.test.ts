import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { Model } from "@opencode-ai/schema/model"
import { Project } from "@opencode-ai/schema/project"
import { Provider } from "@opencode-ai/schema/provider"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { PermissionV2 } from "../src/permission"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionInputTable, SessionTable } from "../src/session/sql"
import { TeamStore } from "../src/team-store"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { SendMessageTool } from "../src/tool/send-message"
import { TaskTool } from "../src/tool/task"
import { Tool } from "../src/tool/tool"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool } from "./lib/tool"

describe("ordinary SendMessage admission boundary", () => {
  test.each([
    "accepted",
    "permission-changed",
    "foreign-target",
    "sibling-target",
    "self-target",
    "*",
    "backend",
    "reviewer-2",
  ] as const)("%s", async (mode) => {
    await using tmp = await tmpdir()
    const observed = { version: "authorized-v1", order: [] as string[], requests: [] as PermissionV2.AssertInput[] }
    const authorizations: Parameters<NonNullable<PermissionV2.Interface["taskAuthorization"]>>[0][] = []
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        EventV2.node,
        SessionProjector.node,
        ToolRegistry.node,
        SendMessageTool.locationNode,
      ]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          PermissionV2.node,
          Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              taskAuthorization: (input) =>
                Effect.sync(() => {
                  authorizations.push(input)
                  observed.order.push("snapshot")
                  return { snapshot: observed.version, current: () => Effect.succeed(observed.version) }
                }),
              assert: (input) =>
                Effect.sync(() => {
                  observed.order.push("assert")
                  observed.requests.push(input)
                  if (mode === "permission-changed") observed.version = "authorized-v2"
                }),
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
        const events = yield* EventV2.Service
        const registry = yield* ToolRegistry.Service
        const parentID = SessionSchema.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        const model = { id: Model.ID.make("controlled"), providerID: Provider.ID.make("test") }
        yield* database.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make(tmp.path), sandboxes: [] })
          .run()
        yield* database.db
          .insert(SessionTable)
          .values({
            id: parentID,
            project_id: Project.ID.global,
            slug: "parent",
            directory: tmp.path,
            title: "Parent",
            version: "test",
            agent: "build",
          })
          .run()
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID: parentID,
          assistantMessageID,
          agent: "build",
          model,
          timestamp: DateTime.makeUnsafe(0),
        })
        const input: SessionAgentTask.Reservation = {
          source: { parentSessionID: parentID, assistantMessageID, toolCallID: "initial-task" },
          prompt: Prompt.make({ text: "Inspect parser" }),
          delivery: "steer",
          guard: { snapshot: "authorized-v1", current: () => "authorized-v1" },
          name: "parser-review",
          description: "Inspect parser",
          agent: "general",
          parentAgent: "build",
          query: { maxTurns: 4, maxOutputTokens: 1234, model },
        }
        const reserved = yield* SessionAgentTask.reserve(database.db, events, input)
        yield* database.db
          .insert(SessionTable)
          .values({
            id: reserved.task.childID,
            parent_id: parentID,
            project_id: Project.ID.global,
            slug: "child",
            directory: tmp.path,
            title: "Child",
            version: "test",
            agent: "general",
          })
          .run()
        yield* SessionAgentTask.admit(database.db, events, { ...input, taskID: reserved.task.taskID })
        const replacement =
          mode === "sibling-target"
            ? yield* SessionAgentTask.reserve(database.db, events, {
                ...input,
                source: { ...input.source, toolCallID: "replacement-task" },
                name: "parser-review-resume",
              })
            : undefined
        if (replacement) {
          yield* database.db
            .insert(SessionTable)
            .values({
              id: replacement.task.childID,
              parent_id: parentID,
              project_id: Project.ID.global,
              slug: "replacement-child",
              directory: tmp.path,
              title: "Restored child",
              version: "test",
              agent: "general",
            })
            .run()
          yield* SessionAgentTask.admit(database.db, events, {
            ...input,
            taskID: replacement.task.taskID,
            source: { ...input.source, toolCallID: "replacement-task" },
          })
        }
        if (mode === "foreign-target")
          yield* database.db
            .update(SessionTable)
            .set({ parent_id: null })
            .where(eq(SessionTable.id, reserved.task.childID))
            .run()
        const spawned: Tool.SpawnInput[] = []
        const spawnAgent: NonNullable<Tool.Context["spawnAgent"]> = (request) =>
          Effect.gen(function* () {
            spawned.push(request)
            observed.order.push("admit")
            if (!request.authorization || !request.assistantMessageID || !request.toolCallID)
              return yield* Effect.die("leaf omitted durable admission identity")
            const admitted = yield* SessionAgentTask.admit(database.db, events, {
              taskID: reserved.task.taskID,
              source: {
                parentSessionID: parentID,
                assistantMessageID: request.assistantMessageID,
                toolCallID: request.toolCallID,
              },
              prompt: Prompt.make({ text: request.prompt }),
              delivery: "steer",
              guard: request.authorization,
            })
            return {
              status: "async_launched" as const,
              taskID: admitted.task.taskID,
              agentId: admitted.task.childID,
              inputID: admitted.receipt.inputID,
              description: request.description,
              prompt: request.prompt,
              outputFile: `task:${admitted.task.taskID}`,
              canReadOutputFile: false,
            }
          })
        const invalidTarget = mode === "*" || mode === "backend" || mode === "reviewer-2" ? mode : undefined
        const invocation = {
          sessionID:
            replacement?.task.childID ?? (mode === "self-target" || invalidTarget ? reserved.task.childID : parentID),
          assistantMessageID,
          agent: AgentV2.ID.make("build"),
          spawnAgent,
          call: {
            type: "tool-call" as const,
            id: "followup-call",
            name: "SendMessage",
            input: {
              to: invalidTarget ?? reserved.task.childID,
              summary: "Check new constraint",
              message: "Inspect parser with the updated requirement",
            },
          },
        }
        const result = yield* settleTool(registry, invocation)
        if (invalidTarget) {
          expect(result.result).toEqual({
            type: "error",
            value:
              "Ordinary SendMessage accepts 'parent', '..', your direct parent's session ID, or a child agentId returned by Task in your current session. Other recipient names and '*' broadcast require a Team context.",
          })
          expect(spawned).toHaveLength(0)
          expect(observed.order).toEqual([])
          expect(observed.requests).toHaveLength(0)
          expect(authorizations).toHaveLength(0)
          expect(yield* database.db.select({ id: SessionInputTable.id }).from(SessionInputTable)).toHaveLength(1)
          expect(yield* SessionAgentTask.inputs(database.db, reserved.task.taskID)).toHaveLength(1)
          expect(
            yield* SessionAgentTask.findSource(database.db, {
              parentSessionID: invocation.sessionID,
              assistantMessageID,
              toolCallID: invocation.call.id,
            }),
          ).toBeUndefined()
          return
        }
        if (mode === "sibling-target" || mode === "self-target") {
          expect(result.result.type).toBe("error")
          expect(result.result.value).toContain(
            mode === "sibling-target" ? "This is a sibling session" : "This is your current session",
          )
          expect(result.result.value).toContain(
            mode === "self-target" ? "Continue your current task directly" : "delivered automatically to your parent",
          )
          expect(spawned).toHaveLength(0)
          expect(observed.order).toEqual([])
          expect(authorizations).toHaveLength(0)
          expect(yield* SessionAgentTask.inputs(database.db, reserved.task.taskID)).toHaveLength(1)
          if (replacement) expect(yield* SessionAgentTask.inputs(database.db, replacement.task.taskID)).toHaveLength(1)
          expect(
            yield* SessionAgentTask.findSource(database.db, {
              parentSessionID: invocation.sessionID,
              assistantMessageID,
              toolCallID: invocation.call.id,
            }),
          ).toBeUndefined()
          return
        }
        if (mode === "foreign-target") {
          expect(result.result).toEqual({ type: "error", value: "Unknown ordinary child agent for this session" })
          expect(spawned).toHaveLength(0)
          expect(observed.order).toEqual([])
          return
        }
        expect(observed.order).toEqual(["snapshot", "assert", "admit"])
        expect(authorizations).toEqual([
          {
            sessionID: parentID,
            parentAgent: AgentV2.ID.make("build"),
            childAgent: AgentV2.ID.make("general"),
            childSessionID: reserved.task.childID,
          },
        ])
        expect(observed.requests[0]).toMatchObject({
          action: "task",
          resources: ["general"],
          agent: "build",
          source: { type: "tool", messageID: assistantMessageID, callID: "followup-call" },
        })
        expect(spawned[0]).toMatchObject({
          followupTo: reserved.task.childID,
          sourceAgent: "build",
          assistantMessageID,
          toolCallID: "followup-call",
          agent: "general",
          name: "parser-review",
          description: "Check new constraint",
        })
        expect(spawned[0]).not.toHaveProperty("model")
        expect(spawned[0]).not.toHaveProperty("maxTurns")
        expect(spawned[0]).not.toHaveProperty("maxOutputTokens")
        if (mode === "permission-changed") {
          expect(result.result).toMatchObject({
            type: "error",
            value: expect.stringContaining("authorization-changed"),
          })
          expect(yield* SessionAgentTask.inputs(database.db, reserved.task.taskID)).toHaveLength(1)
          expect(
            yield* SessionAgentTask.findSource(database.db, { ...input.source, toolCallID: "followup-call" }),
          ).toBeUndefined()
          return
        }
        const receipt = yield* SessionAgentTask.findSource(database.db, {
          ...input.source,
          toolCallID: "followup-call",
        })
        expect(receipt?.taskID).toBe(reserved.task.taskID)
        expect(result.output?.structured).toMatchObject({
          success: true,
          taskID: reserved.task.taskID,
          agentId: reserved.task.childID,
          inputID: receipt?.inputID,
        })
        expect((yield* settleTool(registry, invocation)).output?.structured).toEqual(result.output?.structured)
        expect(yield* SessionAgentTask.inputs(database.db, reserved.task.taskID)).toHaveLength(2)
        expect((yield* SessionAgentTask.latest(database.db, reserved.task.childID))?.query).toEqual(input.query)
        const implicitSummary = {
          ...invocation,
          call: {
            ...invocation.call,
            id: "followup-without-summary",
            input: { to: reserved.task.childID, message: "Check the previous requirement" },
          },
        }
        const firstImplicit = yield* settleTool(registry, implicitSummary)
        expect(spawned.at(-1)?.description).toBe(input.description)
        yield* SessionAgentTask.claim(database.db, events, {
          taskID: reserved.task.taskID,
          outcome: { status: "cancelled", reason: "stop" },
        })
        yield* SessionAgentTask.settle(database.db, events, { taskID: reserved.task.taskID })
        yield* SessionAgentTask.reserve(database.db, events, {
          ...input,
          childID: reserved.task.childID,
          source: { ...input.source, toolCallID: "new-phase" },
          description: "Changed phase description",
        })
        expect((yield* settleTool(registry, implicitSummary)).output?.structured).toEqual(
          firstImplicit.output?.structured,
        )
        expect(spawned.at(-1)?.description).toBe(input.description)
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })
})

describe("Task branch authorization", () => {
  test.each(["ordinary", "static", "dynamic", "team"] as const)("%s keeps its own launch boundary", async (mode) => {
    await using tmp = await tmpdir()
    const requests: PermissionV2.AssertInput[] = []
    const layer = AppNodeBuilder.build(
      LayerNode.group([Database.node, AgentV2.node, TeamStore.node, ToolRegistry.node, TaskTool.node]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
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
        expect(requests).toHaveLength(1)
        expect(result.result).toEqual({
          type: "text",
          value: expect.stringContaining("Briefly tell the user what you launched and end your response"),
        })
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })
})
