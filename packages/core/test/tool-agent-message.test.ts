import { describe, expect, test } from "bun:test"
import path from "node:path"
import { and, asc, eq, isNull } from "drizzle-orm"
import { DateTime, Effect, Layer } from "effect"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Global } from "../src/global"
import { PermissionV2 } from "../src/permission"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { AgentMessage } from "../src/session/agent-message"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import {
  SessionAgentTaskInputTable,
  SessionAgentTaskTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
} from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { TeamStore } from "../src/team-store"
import { SendMessageTool } from "../src/tool/send-message"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { Tool } from "../src/tool/tool"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool } from "./lib/tool"

const model = { id: Model.ID.make("controlled"), providerID: Provider.ID.make("test") }
const guard = { snapshot: "original-authorization", current: () => "original-authorization" }

const fixture = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const registry = yield* ToolRegistry.Service
  const teams = yield* TeamStore.Service
  const store = yield* SessionStore.Service
  const rootID = SessionSchema.ID.create()
  const foreignID = SessionSchema.ID.create()
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("D:/fixture"), sandboxes: [] })
    .run()
  yield* database.db
    .insert(SessionTable)
    .values(
      [rootID, foreignID].map((id) => ({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "D:/fixture",
        title: "Main",
        version: "test",
        agent: "build",
      })),
    )
    .run()
  const create = Effect.fn(function* (parentID: SessionSchema.ID, name: string, registered = true) {
    const assistant = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID: parentID,
      assistantMessageID: assistant,
      agent: parentID === rootID || parentID === foreignID ? "build" : "general",
      model,
      timestamp: DateTime.makeUnsafe(0),
    })
    const reservation: SessionAgentTask.Reservation = {
      source: { parentSessionID: parentID, assistantMessageID: assistant, toolCallID: "task-create" },
      prompt: Prompt.make({ text: "Complete the assigned review" }),
      delivery: "steer",
      guard,
      name,
      description: "Review",
      agent: "general",
      parentAgent: "build",
      query: { contextMode: "fresh", ...(registered ? { name } : {}) },
    }
    const reserved = yield* SessionAgentTask.reserve(database.db, events, reservation)
    yield* database.db
      .insert(SessionTable)
      .values({
        id: reserved.task.childID,
        parent_id: parentID,
        project_id: Project.ID.global,
        slug: reserved.task.childID,
        directory: "D:/fixture",
        title: name,
        version: "test",
        agent: "general",
      })
      .run()
    yield* SessionAgentTask.admit(database.db, events, { ...reservation, taskID: reserved.task.taskID })
    yield* SessionInput.promoteSteerInputs(database.db, events, reserved.task.childID, Number.MAX_SAFE_INTEGER)
    return reserved.task
  })
  const first = yield* create(rootID, "backend")
  const second = yield* create(rootID, "frontend")
  const nested = yield* create(first.childID, "validator")
  const foreign = yield* create(foreignID, "foreign")
  const callbacks: Parameters<NonNullable<Tool.Context["sendAgentMessage"]>>[0][] = []
  const send: NonNullable<Tool.Context["sendAgentMessage"]> = (request) =>
    Effect.gen(function* () {
      callbacks.push(request)
      const target = yield* AgentMessage.resolve(database.db, request.sender.sessionID, request.targetSessionID)
      if (!target.task)
        return yield* AgentMessage.admitMain(database.db, events, {
          ...request.sender,
          targetSessionID: request.targetSessionID,
          message: request.message,
          summary: request.summary,
        })
      const admitted = yield* SessionAgentTask.admit(database.db, events, {
        taskID: target.task.taskID,
        source: {
          parentSessionID: target.owner.id,
          senderSessionID: request.sender.sessionID,
          assistantMessageID: request.sender.assistantMessageID,
          toolCallID: request.sender.toolCallID,
        },
        prompt: Prompt.make({ text: request.message }),
        delivery: "steer",
        guard,
      })
      return {
        status: "queued" as const,
        agentId: admitted.task.childID,
        taskID: admitted.task.taskID,
        inputID: admitted.receipt.inputID,
      }
    })
  const invocation = Effect.fn(function* (senderID: SessionSchema.ID, to: string) {
    const assistantMessageID = SessionMessage.ID.create()
    const agent = AgentV2.ID.make(senderID === rootID ? "build" : "general")
    const input = { to, message: "Parser cause found; verification continues.", summary: "Parser progress" }
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID: senderID,
      assistantMessageID,
      agent,
      model,
      timestamp: DateTime.makeUnsafe(1),
    })
    yield* events.publish(SessionEvent.Tool.Input.Started, {
      sessionID: senderID,
      assistantMessageID,
      callID: "message-call",
      name: "SendMessage",
      timestamp: DateTime.makeUnsafe(2),
    })
    yield* events.publish(SessionEvent.Tool.Called, {
      sessionID: senderID,
      assistantMessageID,
      callID: "message-call",
      tool: "SendMessage",
      input,
      provider: { executed: false },
      timestamp: DateTime.makeUnsafe(3),
    })
    return {
      sessionID: senderID,
      assistantMessageID,
      agent,
      sendAgentMessage: send,
      call: { type: "tool-call" as const, id: "message-call", name: "SendMessage", input },
    }
  })
  return {
    database,
    events,
    registry,
    teams,
    store,
    rootID,
    foreignID,
    first,
    second,
    nested,
    foreign,
    callbacks,
    create,
    invocation,
  }
})

async function run<A, E>(effect: Effect.Effect<A, E, Effect.Services<typeof fixture>>) {
  await using tmp = await tmpdir()
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      SessionProjector.node,
      SessionStore.node,
      TeamStore.node,
      ToolRegistry.node,
      SendMessageTool.locationNode,
    ]),
    [
      [Database.node, Database.layerFromPath(path.join(tmp.path, "messages.sqlite"))],
      [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      [
        PermissionV2.node,
        Layer.succeed(
          PermissionV2.Service,
          PermissionV2.Service.of({
            assert: (input) =>
              input.action === "SendMessage"
                ? Effect.sync(() => {
                    expect(input.resources).toEqual(["*"])
                    expect(input.source?.type).toBe("tool")
                  })
                : Effect.die("ordinary message must not request a new Task permission"),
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
  return await Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(layer)))
}

describe("Claude ordinary Agent messaging", () => {
  test.each(["sibling", "ancestor"] as const)(
    "resuming a %s preserves ownership and restores its result recipient",
    async (relationship) => {
      await run(Effect.gen(function* () {
        const f = yield* fixture
        yield* SessionAgentTask.claim(f.database.db, f.events, {
          taskID: f.first.taskID,
          outcome: { status: "cancelled", reason: "stopped", cancellationSource: "agent" },
        })
        yield* SessionAgentTask.settle(f.database.db, f.events, { taskID: f.first.taskID })
        const sender = relationship === "sibling" ? f.second : f.nested
        const request = yield* f.invocation(sender.childID, "backend")
        const reservation: SessionAgentTask.Reservation = {
          childID: f.first.childID, name: f.first.name, description: f.first.description,
          agent: f.first.agent, parentAgent: f.first.parentAgent, query: f.first.query, guard,
          source: { parentSessionID: f.rootID, senderSessionID: sender.childID,
            assistantMessageID: request.assistantMessageID, toolCallID: request.call.id },
          prompt: Prompt.make({ text: request.call.input.message }), delivery: "steer",
        }
        const resumed = yield* SessionAgentTask.reserve(f.database.db, f.events, reservation)
        expect(resumed.task.source.parentSessionID).toBe(f.rootID)
        expect(resumed.task.authorization).toBe(guard.snapshot)
        expect(resumed.task.reportTo).toEqual(relationship === "sibling"
          ? { sessionID: sender.childID, taskID: sender.taskID } : undefined)
        // Rebuild the reserved projection while retaining the original stopped run.
        yield* f.database.db.delete(SessionAgentTaskTable).where(eq(SessionAgentTaskTable.task_id, resumed.task.taskID)).run()
        yield* SessionAgentTask.projectReserved(f.database.db, resumed.task, resumed.receipt, resumed.task.childID)
        expect(yield* SessionAgentTask.get(f.database.db, resumed.task.taskID)).toEqual(resumed.task)
        expect((yield* SessionAgentTask.latest(f.database.db, f.first.childID))?.reportTo).toEqual(resumed.task.reportTo)
        expect(yield* SessionAgentTask.pendingReports(f.database.db, sender.taskID))
          .toHaveLength(relationship === "sibling" ? 1 : 0)
        yield* SessionAgentTask.admit(f.database.db, f.events, { ...reservation, taskID: resumed.task.taskID })
        yield* SessionAgentTask.claim(f.database.db, f.events, {
          taskID: resumed.task.taskID,
          outcome: { status: "cancelled", reason: "stopped", cancellationSource: "agent" },
        })
        const receiver = relationship === "sibling" ? sender.childID : f.rootID
        const notification: SessionAgentTask.Notification = {
          id: SessionMessage.ID.make(`msg_task_notification_${resumed.task.taskID}`),
          parentSessionID: receiver, prompt: Prompt.make({ text: "Verification stopped" }),
        }
        expect((yield* Effect.exit(SessionAgentTask.settle(f.database.db, f.events, {
          taskID: resumed.task.taskID,
          notification: { ...notification, parentSessionID: relationship === "sibling" ? f.rootID : sender.childID },
        })))._tag).toBe("Failure")
        yield* SessionAgentTask.settle(f.database.db, f.events, { taskID: resumed.task.taskID, notification })
        yield* SessionAgentTask.settle(f.database.db, f.events, { taskID: resumed.task.taskID, notification })
        expect((yield* SessionInput.find(f.database.db, notification.id))?.sessionID).toBe(receiver)
        expect(yield* SessionAgentTask.pendingReports(f.database.db, sender.taskID)).toEqual([])
        expect((yield* SessionAgentTask.get(f.database.db, resumed.task.taskID))?.outcome?.cancellationSource).toBe("agent")
      }))
    },
  )

  test.each(["main", "main-id", "name", "id", "sibling", "nested"] as const)(
    "%s resolves and admits once with actual sender provenance",
    async (mode) => {
      await run(
        Effect.gen(function* () {
          const f = yield* fixture
          const senderID =
            mode === "name" || mode === "id" ? f.rootID : mode === "nested" ? f.second.childID : f.first.childID
          const to =
            mode === "main"
              ? "main"
              : mode === "main-id"
                ? f.rootID
                : mode === "nested"
                  ? "validator"
                  : mode === "id"
                    ? f.second.childID
                    : "frontend"
          const request = yield* f.invocation(senderID, to)
          const result = yield* settleTool(f.registry, request)
          expect(result.output?.structured).toMatchObject({
            success: true,
            target: mode.startsWith("main") ? f.rootID : mode === "nested" ? f.nested.childID : f.second.childID,
          })
          const repeated = yield* settleTool(f.registry, request)
          expect(repeated.output?.structured).toEqual(result.output?.structured)
          const changed = yield* settleTool(f.registry, {
            ...request,
            call: { ...request.call, input: { ...request.call.input, message: "Different content" } },
          })
          expect(changed.result.type).toBe("error")
          const targetID = mode.startsWith("main") ? f.rootID : mode === "nested" ? f.nested.childID : f.second.childID
          const pending = yield* f.database.db
            .select()
            .from(SessionInputTable)
            .where(
              and(
                eq(SessionInputTable.session_id, targetID),
                isNull(SessionInputTable.promoted_seq),
                isNull(SessionInputTable.cancelled_seq),
              ),
            )
          expect(pending).toHaveLength(1)
          if (mode.startsWith("main")) {
            yield* SessionInput.promoteSteerInputs(f.database.db, f.events, targetID, Number.MAX_SAFE_INTEGER)
            const history = yield* f.store.context(targetID)
            expect(history.at(-1)).toMatchObject({
              type: "user",
              metadata: {
                ordinaryTaskProgress: true,
                origin: {
                  sessionID: senderID,
                  assistantMessageID: request.assistantMessageID,
                  toolCallID: "message-call",
                },
              },
            })
            return
          }
          const receipt = yield* f.database.db
            .select()
            .from(SessionAgentTaskInputTable)
            .where(eq(SessionAgentTaskInputTable.input_id, pending[0]!.id))
            .get()
          expect(receipt?.data.source).toEqual({
            parentSessionID: mode === "nested" ? f.first.childID : f.rootID,
            senderSessionID: senderID,
            assistantMessageID: request.assistantMessageID,
            toolCallID: "message-call",
          })
          expect(pending[0]?.agent_task_id).toBe(mode === "nested" ? f.nested.taskID : f.second.taskID)
        }),
      )
    },
  )

  test.each([
    "parent",
    "..",
    "*",
    "missing",
    "foreign",
    "self",
    "wrong-agent",
    "wrong-source",
    "wrong-call",
    "internal",
    "workflow",
  ] as const)("%s is rejected before execution or admission", async (mode) => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const to =
          mode === "foreign"
            ? f.foreign.childID
            : mode === "self"
              ? f.first.childID
              : ["wrong-agent", "wrong-source", "wrong-call", "internal", "workflow"].includes(mode)
                ? "frontend"
                : mode
        const request = yield* f.invocation(f.first.childID, to)
        if (mode === "internal")
          yield* f.database.db
            .delete(SessionAgentTaskInputTable)
            .where(eq(SessionAgentTaskInputTable.task_id, f.first.taskID))
            .run()
        if (mode === "internal")
          yield* f.database.db
            .update(SessionTable)
            .set({ parent_id: f.foreign.childID })
            .where(eq(SessionTable.id, f.first.childID))
            .run()
        if (mode === "workflow")
          yield* f.database.db
            .update(SessionTable)
            .set({ metadata: { dynamicWorkflow: {} } })
            .where(eq(SessionTable.id, f.first.childID))
            .run()
        const result = yield* settleTool(f.registry, {
          ...request,
          ...(mode === "wrong-agent" ? { agent: AgentV2.ID.make("explore") } : {}),
          ...(mode === "wrong-source" ? { assistantMessageID: SessionMessage.ID.create() } : {}),
          ...(mode === "wrong-call" ? { call: { ...request.call, id: "other-call" } } : {}),
        })
        expect(result.result.type).toBe("error")
        expect(f.callbacks).toHaveLength(0)
        expect(
          yield* f.database.db
            .select()
            .from(SessionInputTable)
            .where(
              and(
                eq(SessionInputTable.session_id, f.second.childID),
                isNull(SessionInputTable.promoted_seq),
                isNull(SessionInputTable.cancelled_seq),
              ),
            ),
        ).toHaveLength(0)
      }),
    )
  })

  test("durable registered names exclude labels, survive stopped tasks, and reject reuse across nested owners", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const unnamed = yield* f.create(f.rootID, "display-only", false)
        expect((yield* Effect.exit(AgentMessage.resolve(f.database.db, f.rootID, "display-only")))._tag).toBe("Failure")
        expect((yield* AgentMessage.resolve(f.database.db, f.rootID, unnamed.childID)).target.id).toBe(unnamed.childID)
        yield* SessionAgentTask.claim(f.database.db, f.events, {
          taskID: f.second.taskID,
          outcome: { status: "failed", reason: "test failure" },
        })
        yield* SessionAgentTask.settle(f.database.db, f.events, { taskID: f.second.taskID })
        expect((yield* AgentMessage.resolve(f.database.db, f.first.childID, "frontend")).task?.outcome?.status).toBe(
          "failed",
        )
        expect((yield* Effect.exit(f.create(f.first.childID, "frontend")))._tag).toBe("Failure")
        const roster = yield* AgentMessage.roster(f.database.db, f.first.childID)
        expect(roster).toContain(`main: ${f.rootID}`)
        expect(roster).toContain(`frontend: ${f.second.childID}`)
        expect(roster).toContain(`validator: ${f.nested.childID}`)
        expect(roster).not.toContain("backend:")
        expect(roster).not.toContain("foreign:")
        expect(roster).not.toContain("display-only:")
      }),
    )
  })

  test("forged sender session or non-SendMessage provenance cannot enter the Task ledger", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const request = yield* f.invocation(f.first.childID, "frontend")
        const input = {
          taskID: f.second.taskID,
          source: {
            parentSessionID: f.rootID,
            senderSessionID: f.first.childID,
            assistantMessageID: request.assistantMessageID,
            toolCallID: "message-call",
          },
          prompt: Prompt.make({ text: request.call.input.message }),
          delivery: "steer" as const,
          guard,
        }
        for (const source of [
          { ...input.source, senderSessionID: f.foreign.childID },
          { ...input.source, toolCallID: "other-call" },
          { ...input.source, parentSessionID: f.foreignID },
        ])
          expect((yield* Effect.exit(SessionAgentTask.admit(f.database.db, f.events, { ...input, source })))._tag).toBe(
            "Failure",
          )
        const admitted = yield* SessionAgentTask.admit(f.database.db, f.events, input)
        expect(
          (yield* Effect.exit(
            SessionAgentTask.admit(f.database.db, f.events, {
              ...input,
              source: { ...input.source, senderSessionID: f.rootID },
            }),
          ))._tag,
        ).toBe("Failure")
        expect(yield* SessionAgentTask.inputs(f.database.db, f.second.taskID)).toHaveLength(2)
        expect(admitted.receipt.source.senderSessionID).toBe(f.first.childID)
      }),
    )
  })

  test("a SendMessage invocation cannot change recipient across Task owners or main", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        for (const [first, second] of [
          ["frontend", "validator"],
          ["main", "frontend"],
          ["frontend", "main"],
        ]) {
          const request = yield* f.invocation(f.first.childID, first!)
          expect((yield* settleTool(f.registry, request)).result.type).not.toBe("error")
          expect(
            (yield* settleTool(f.registry, {
              ...request,
              call: { ...request.call, input: { ...request.call.input, to: second! } },
            })).result.type,
          ).toBe("error")
        }
      }),
    )
  })

  test("name reservation covers a preparing agent before its child session exists", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const request = yield* f.invocation(f.rootID, "frontend")
        const input: SessionAgentTask.Reservation = {
          source: {
            parentSessionID: f.rootID,
            assistantMessageID: request.assistantMessageID,
            toolCallID: "reserve-one",
          },
          name: "pending",
          description: "Prepare",
          agent: "general",
          query: { contextMode: "fresh", name: "pending" },
          prompt: Prompt.make({ text: "Prepare" }),
          delivery: "steer",
          guard,
        }
        const reserved = yield* SessionAgentTask.reserve(f.database.db, f.events, input)
        expect((yield* SessionAgentTask.reserve(f.database.db, f.events, input)).replayed).toBe(true)
        expect(
          (yield* Effect.exit(
            SessionAgentTask.reserve(f.database.db, f.events, {
              ...input,
              source: { ...input.source, toolCallID: "reserve-two" },
            }),
          ))._tag,
        ).toBe("Failure")
        expect((yield* SessionAgentTask.get(f.database.db, reserved.task.taskID))?.state).toBe("preparing")
      }),
    )
  })

  test("main messages retain trusted provenance when rebuilding the durable projection", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const request = yield* f.invocation(f.first.childID, "main")
        const sent = yield* settleTool(f.registry, request)
        const inputID = SessionAgentTask.messageInputID({
          sessionID: request.sessionID,
          assistantMessageID: request.assistantMessageID,
          toolCallID: request.call.id,
        })
        yield* SessionInput.promoteSteerInputs(f.database.db, f.events, f.rootID, Number.MAX_SAFE_INTEGER)
        const original = (yield* f.store.context(f.rootID)).find((message) => message.id === inputID)
        const copiedID = SessionMessage.ID.make("msg_agent_progress_untrusted")
        yield* SessionInput.admit(f.database.db, f.events, {
          sessionID: f.rootID,
          id: copiedID,
          delivery: "steer",
          prompt: (yield* SessionInput.find(f.database.db, inputID))!.prompt,
        })
        yield* SessionInput.promoteSteerInputs(f.database.db, f.events, f.rootID, Number.MAX_SAFE_INTEGER)
        const records = (yield* f.database.db
          .select()
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, f.rootID))
          .orderBy(asc(EventTable.seq))).map((row) => ({
          id: row.id,
          aggregateID: row.aggregate_id,
          seq: row.seq,
          type: row.type,
          data: row.data,
        }))
        yield* f.database.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, f.rootID)).run()
        yield* f.database.db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, f.rootID)).run()
        yield* f.events.remove(f.rootID)
        yield* f.events.replayAll(records)
        const restored = yield* f.store.context(f.rootID)
        expect(restored.find((message) => message.id === inputID)?.metadata).toEqual(original?.metadata)
        expect(restored.find((message) => message.id === copiedID)?.metadata).toBeUndefined()
        expect((yield* settleTool(f.registry, request)).output?.structured).toEqual(sent.output?.structured)
      }),
    )
  })

  test("sender provenance and registered name survive replay of a child's entire Task projection", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const request = yield* f.invocation(f.first.childID, "frontend")
        const sent = yield* settleTool(f.registry, request)
        const saved = yield* SessionAgentTask.inputs(f.database.db, f.second.taskID)
        const row = yield* f.database.db.select().from(SessionTable).where(eq(SessionTable.id, f.second.childID)).get()
        if (!row) return yield* Effect.die("Missing fixture child")
        const records = (yield* f.database.db
          .select()
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, f.second.childID))
          .orderBy(asc(EventTable.seq))).map((event) => ({
          id: event.id,
          aggregateID: event.aggregate_id,
          seq: event.seq,
          type: event.type,
          data: event.data,
        }))
        yield* f.database.db
          .delete(SessionAgentTaskTable)
          .where(eq(SessionAgentTaskTable.task_id, f.second.taskID))
          .run()
        yield* f.database.db.delete(SessionTable).where(eq(SessionTable.id, f.second.childID)).run()
        yield* f.events.remove(f.second.childID)
        yield* f.events.replay(records[0]!)
        yield* f.database.db.insert(SessionTable).values(row).run()
        yield* f.events.replayAll(records.slice(1))
        expect(yield* SessionAgentTask.inputs(f.database.db, f.second.taskID)).toEqual(saved)
        expect((yield* AgentMessage.resolve(f.database.db, f.first.childID, "frontend")).task?.query.name).toBe(
          "frontend",
        )
        expect((yield* settleTool(f.registry, request)).output?.structured).toEqual(sent.output?.structured)
      }),
    )
  })

  test("main message retries keep their saved sender Task after that agent resumes", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        const request = yield* f.invocation(f.first.childID, "main")
        const sent = yield* settleTool(f.registry, request)
        yield* SessionAgentTask.claim(f.database.db, f.events, {
          taskID: f.first.taskID,
          outcome: { status: "failed", reason: "test failure" },
        })
        yield* SessionAgentTask.settle(f.database.db, f.events, { taskID: f.first.taskID })
        const resume = yield* f.invocation(f.rootID, "backend")
        yield* SessionAgentTask.reserve(f.database.db, f.events, {
          childID: f.first.childID,
          name: "New display label",
          description: "Next assignment",
          agent: "general",
          parentAgent: "build",
          query: f.first.query,
          source: {
            parentSessionID: f.rootID,
            senderSessionID: f.rootID,
            assistantMessageID: resume.assistantMessageID,
            toolCallID: resume.call.id,
          },
          prompt: Prompt.make({ text: "Next assignment" }),
          delivery: "steer",
          guard,
        })
        expect((yield* settleTool(f.registry, request)).output?.structured).toEqual(sent.output?.structured)
      }),
    )
  })

  test("Team recipient names resolve through explicit Team delivery instead of ordinary messaging", async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture
        yield* f.teams.create({
          name: "team",
          leadAgentId: "team-lead",
          leadSessionID: f.rootID,
          leadAgentType: "build",
          cwd: "D:/fixture",
        })
        yield* f.teams.addMember({
          teamName: "team",
          member: {
            name: "backend",
            agentId: "backend@team",
            agentType: "general",
            sessionID: f.first.childID,
            status: "active",
            cwd: "D:/fixture",
            joinedAt: Date.now(),
          },
        })
        const request = yield* f.invocation(f.rootID, "backend")
        const deliveries: Parameters<NonNullable<Tool.Context["sendTeamMessage"]>>[0][] = []
        expect((yield* settleTool(f.registry, request)).result.type).toBe("error")
        const result = yield* settleTool(f.registry, {
          ...request,
          sendTeamMessage: (input) => Effect.sync(() => {
            deliveries.push(input)
            return { inputID: "msg_team_delivery" }
          }),
        })
        expect(result.output?.structured).toMatchObject({ success: true, target: "backend" })
        expect(deliveries).toEqual([{
          targetSessionID: f.first.childID,
          message: request.call.input.message,
          summary: request.call.input.summary,
          type: undefined,
          sender: { sessionID: f.rootID, assistantMessageID: request.assistantMessageID,
            toolCallID: request.call.id, agent: request.agent },
        }])
        expect(f.callbacks).toHaveLength(0)
      }),
    )
  })
})
