import { describe, expect, test } from "bun:test"
import path from "node:path"
import { asc, eq } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Event } from "@opencode-ai/schema/event"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Global } from "../src/global"
import { PermissionV2 } from "../src/permission"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionAgentTaskTable, SessionInputTable, SessionMessageTable, SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { TeamStore } from "../src/team-store"
import { SendMessageTool } from "../src/tool/send-message"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool } from "./lib/tool"

describe.each(["parent", ".."] as const)("ordinary child to %s progress", (parentTarget) => {
  test.each([
    "parent",
    "parent-id",
    "implicit-agent",
    "wrong-agent",
    "wrong-source",
    "wrong-call",
    "foreign-parent",
    "foreign-target",
    "missing-ledger",
    "missing-owner",
    "wrong-owner",
    "owner-stops-at-admission",
    "closed-task",
    "settled-task",
    "no-parent",
    "team-recipient",
  ] as const)("%s", async (mode) => {
    await using tmp = await tmpdir()
    const permissionCalls: string[] = []
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        BackgroundJob.node,
        EventV2.node,
        SessionProjector.node,
        SessionStore.node,
        TeamStore.node,
        ToolRegistry.node,
        SendMessageTool.locationNode,
      ]),
      [
        [Database.node, Database.layerFromPath(path.join(tmp.path, "progress.sqlite"))],
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          PermissionV2.node,
          Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: () =>
                Effect.sync(() => {
                  permissionCalls.push("assert")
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
    const saved = await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const teams = yield* TeamStore.Service
        const parentID = SessionSchema.ID.create()
        const foreignID = SessionSchema.ID.create()
        const parentAssistant = SessionMessage.ID.create()
        const childAssistant = SessionMessage.ID.create()
        const model = { id: Model.ID.make("controlled"), providerID: Provider.ID.make("test") }
        const admitted: EventV2.Payload<typeof SessionEvent.PromptAdmitted>[] = []
        yield* events.listen((event) =>
          Effect.sync(() => {
            if (Schema.is(SessionEvent.PromptAdmitted)(event) && event.metadata?.ordinaryTaskProgress === true)
              admitted.push(event)
          }),
        )
        yield* database.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make(tmp.path), sandboxes: [] })
          .run()
        yield* database.db
          .insert(SessionTable)
          .values(
            [parentID, foreignID].map((id) => ({
              id,
              project_id: Project.ID.global,
              slug: id,
              directory: tmp.path,
              title: "Parent",
              version: "test",
              agent: "build",
            })),
          )
          .run()
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID: parentID,
          assistantMessageID: parentAssistant,
          agent: "build",
          model,
          timestamp: DateTime.makeUnsafe(0),
        })
        const reservation: SessionAgentTask.Reservation = {
          source: { parentSessionID: parentID, assistantMessageID: parentAssistant, toolCallID: "original-task" },
          prompt: Prompt.make({ text: "Inspect parser and report." }),
          delivery: "steer",
          guard: { snapshot: "allowed", current: () => "allowed" },
          name: "parser-child",
          description: "Inspect parser",
          agent: "general",
          parentAgent: "build",
          query: { maxTurns: 4, model },
        }
        const reserved = yield* SessionAgentTask.reserve(database.db, events, reservation)
        const childID = reserved.task.childID
        yield* database.db
          .insert(SessionTable)
          .values({
            id: childID,
            parent_id: parentID,
            project_id: Project.ID.global,
            slug: "child",
            directory: tmp.path,
            title: "Child",
            version: "test",
            agent: mode === "implicit-agent" ? null : "general",
          })
          .run()
        yield* SessionAgentTask.admit(database.db, events, { ...reservation, taskID: reserved.task.taskID })
        yield* SessionInput.promoteSteerInputs(database.db, events, childID, Number.MAX_SAFE_INTEGER)
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID: childID,
          assistantMessageID: childAssistant,
          agent: "general",
          model,
          timestamp: DateTime.makeUnsafe(1),
        })
        const input = {
          to: mode === "parent-id" ? parentID : mode === "foreign-target" ? foreignID : parentTarget,
          summary: "Parser progress",
          message: "Parser cause found; verification continues.",
        }
        yield* events.publish(SessionEvent.Tool.Input.Started, {
          sessionID: childID,
          assistantMessageID: childAssistant,
          callID: "progress-call",
          name: "SendMessage",
          timestamp: DateTime.makeUnsafe(2),
        })
        yield* events.publish(SessionEvent.Tool.Called, {
          sessionID: childID,
          assistantMessageID: childAssistant,
          callID: "progress-call",
          tool: "SendMessage",
          input,
          provider: { executed: false },
          timestamp: DateTime.makeUnsafe(3),
        })
        if (mode !== "missing-owner")
          yield* jobs.start({
            id: reserved.task.taskID,
            type: "task",
            metadata: {
              ordinaryTask: true,
              parentSessionId: mode === "wrong-owner" ? foreignID : parentID,
              sessionId: childID,
              agent: "general",
            },
            run: Effect.never,
          })
        if (mode === "closed-task" || mode === "settled-task")
          yield* SessionAgentTask.claim(database.db, events, {
            taskID: reserved.task.taskID,
            outcome: { status: "cancelled", reason: "stopped", text: "Stopped.", inputIDs: [reserved.task.inputID] },
          })
        if (mode === "settled-task")
          yield* SessionAgentTask.settle(database.db, events, { taskID: reserved.task.taskID })
        if (mode === "foreign-parent")
          yield* database.db
            .update(SessionTable)
            .set({ parent_id: foreignID })
            .where(eq(SessionTable.id, childID))
            .run()
        const unrelated = SessionSchema.ID.create()
        if (mode === "owner-stops-at-admission")
          yield* events.project(SessionEvent.PromptAdmitted, (event) =>
            event.data.metadata?.ordinaryTaskProgress === true
              ? jobs.cancel(reserved.task.taskID).pipe(Effect.asVoid)
              : Effect.void,
          )
        if (mode === "missing-ledger")
          yield* database.db
            .insert(SessionTable)
            .values({
              id: unrelated,
              parent_id: parentID,
              project_id: Project.ID.global,
              slug: "unregistered",
              directory: tmp.path,
              title: "Unregistered child",
              version: "test",
              agent: "general",
            })
            .run()
        if (mode === "team-recipient") {
          yield* teams.create({
            name: "progress-team",
            leadAgentId: "team-lead",
            leadSessionID: parentID,
            leadAgentType: "build",
            cwd: tmp.path,
          })
          for (const member of [
            { agentId: childID, name: "parser-child", sessionID: childID },
            { agentId: foreignID, name: parentTarget, sessionID: foreignID },
          ])
            yield* teams.addMember({
              teamName: "progress-team",
              member: { ...member, agentType: "general", cwd: tmp.path, joinedAt: 0, status: "active" },
            })
        }
        const invocation = {
          sessionID: mode === "no-parent" ? parentID : mode === "missing-ledger" ? unrelated : childID,
          assistantMessageID: mode === "wrong-source" ? parentAssistant : childAssistant,
          agent: AgentV2.ID.make(mode === "wrong-agent" ? "build" : "general"),
          call: {
            type: "tool-call" as const,
            id: mode === "wrong-call" ? "forged-call" : "progress-call",
            name: "SendMessage",
            input,
          },
        }
        const beforeTasks = yield* database.db.select({ id: SessionAgentTaskTable.task_id }).from(SessionAgentTaskTable)
        const initialResults = yield* Effect.all(
          [settleTool(registry, invocation), ...(mode === "parent" ? [settleTool(registry, invocation)] : [])],
          { concurrency: 2 },
        )
        const result = initialResults[0]!
        if (mode === "parent") expect(initialResults[1]?.output?.structured).toEqual(result.output?.structured)
        expect(permissionCalls).toEqual([])
        expect(yield* database.db.select({ id: SessionAgentTaskTable.task_id }).from(SessionAgentTaskTable)).toEqual(
          beforeTasks,
        )
        if (mode === "team-recipient") {
          expect(result.output?.structured).toMatchObject({ success: true, target: parentTarget })
          expect(result.output?.structured).not.toHaveProperty("inputID")
          expect(admitted).toHaveLength(0)
          expect(
            yield* database.db
              .select({ id: SessionInputTable.id })
              .from(SessionInputTable)
              .where(eq(SessionInputTable.session_id, parentID)),
          ).toHaveLength(0)
          const mailbox = yield* teams.listMessages({ teamName: "progress-team", recipient: parentTarget })
          expect(mailbox).toHaveLength(1)
          expect(mailbox[0]).toMatchObject({ from: "parser-child", to: parentTarget, text: input.message })
          expect(yield* teams.listMessages({ teamName: "progress-team", recipient: "team-lead" })).toHaveLength(0)
          return
        }
        if (mode !== "parent" && mode !== "parent-id" && mode !== "implicit-agent") {
          expect(result.result.type).toBe("error")
          expect(admitted).toHaveLength(0)
          expect(
            yield* database.db
              .select({ id: SessionInputTable.id })
              .from(SessionInputTable)
              .where(eq(SessionInputTable.session_id, parentID)),
          ).toHaveLength(0)
          if (mode === "missing-owner") expect(result.result.value).toContain("does not resume old work")
          if (mode === "no-parent") expect(result.result.value).toContain("This session has no parent Task to message")
          return
        }
        expect(result.output?.structured).toMatchObject({
          success: true,
          target: parentID,
          agentId: childID,
          taskID: reserved.task.taskID,
        })
        expect(admitted).toHaveLength(1)
        expect(admitted[0]?.metadata?.origin).toEqual({
          kind: "agent-message",
          taskID: reserved.task.taskID,
          sessionID: childID,
          assistantMessageID: childAssistant,
          toolCallID: "progress-call",
        })
        const rows = yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, parentID))
        expect(rows).toHaveLength(1)
        expect(rows[0]?.delivery).toBe("steer")
        expect(rows[0]?.promoted_seq).toBeNull()
        expect(rows[0]?.prompt.text).toContain(`"agentId":"${childID}"`)
        expect(rows[0]?.prompt.text).toContain(`"taskID":"${reserved.task.taskID}"`)
        expect(rows[0]?.prompt.text).toContain(input.message)
        expect((yield* SessionAgentTask.get(database.db, reserved.task.taskID))?.state).toBe("running")
        const retry = {
          ...invocation,
          call: { ...invocation.call, input: { ...input, to: input.to === "parent" ? parentID : "parent" } },
        }
        expect((yield* settleTool(registry, retry)).output?.structured).toEqual(result.output?.structured)
        const relative = { ...invocation, call: { ...invocation.call, input: { ...input, to: ".." } } }
        const concurrent = yield* Effect.all(
          [settleTool(registry, invocation), settleTool(registry, retry), settleTool(registry, relative)],
          { concurrency: 3 },
        )
        expect(concurrent.map((value) => value.output?.structured)).toEqual([
          result.output?.structured,
          result.output?.structured,
          result.output?.structured,
        ])
        expect(
          (yield* settleTool(registry, {
            ...invocation,
            call: { ...invocation.call, input: { ...input, message: "Changed contents" } },
          })).result.type,
        ).toBe("error")
        expect(admitted).toHaveLength(1)
        yield* jobs.cancel(reserved.task.taskID)
        expect((yield* settleTool(registry, retry)).output?.structured).toEqual(result.output?.structured)
        expect(admitted).toHaveLength(1)
        expect(yield* SessionAgentTask.inputs(database.db, reserved.task.taskID)).toHaveLength(1)
        return {
          parentID,
          inputID: SessionMessage.ID.make(rows[0]!.id),
          metadata: admitted[0]!.metadata,
          text: rows[0]!.prompt.text,
        }
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
    if (!saved) return
    // Rebuild every service against the same file: no in-memory owner or event
    // envelope remains available to supply the admitted message's provenance.
    await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const jobs = yield* BackgroundJob.Service
        const sessions = yield* SessionStore.Service
        expect(yield* jobs.list()).toHaveLength(0)
        const page = yield* EventV2.readAggregate(database.db, {
          aggregateID: saved.parentID,
          limit: 100,
          manifest: { definitions: Event.durable(SessionEvent.DurableDefinitions), schema: SessionEvent.Durable },
        })
        const admission = page.events.find(Schema.is(SessionEvent.PromptAdmitted))
        expect(admission?.metadata).toBeUndefined()
        expect(admission?.data.metadata).toEqual(saved.metadata)
        yield* SessionInput.promoteSteerInputs(database.db, events, saved.parentID, Number.MAX_SAFE_INTEGER)
        expect(
          (yield* sessions.context(saved.parentID)).find((message) => message.id === saved.inputID)?.metadata,
        ).toEqual(saved.metadata)

        // A normal prompt may copy both the progress body and its ID prefix;
        // neither supplies trusted ordinary-message provenance.
        const copiedID = SessionMessage.ID.make("msg_agent_progress_untrusted")
        yield* SessionInput.admit(database.db, events, {
          id: copiedID,
          sessionID: saved.parentID,
          delivery: "steer",
          prompt: Prompt.make({ text: saved.text }),
        })
        yield* SessionInput.promoteSteerInputs(database.db, events, saved.parentID, Number.MAX_SAFE_INTEGER)
        expect(
          (yield* sessions.context(saved.parentID)).find((message) => message.id === copiedID)?.metadata,
        ).toBeUndefined()

        const history = yield* database.db
          .select({
            id: EventTable.id,
            type: EventTable.type,
            seq: EventTable.seq,
            aggregateID: EventTable.aggregate_id,
            data: EventTable.data,
          })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, saved.parentID))
          .orderBy(asc(EventTable.seq))
        yield* database.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, saved.parentID)).run()
        yield* database.db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, saved.parentID)).run()
        yield* events.remove(saved.parentID)
        expect(yield* sessions.context(saved.parentID)).toEqual([])
        yield* events.replayAll(history)
        const restored = yield* sessions.context(saved.parentID)
        expect(restored.find((message) => message.id === saved.inputID)?.metadata).toEqual(saved.metadata)
        expect(restored.find((message) => message.id === copiedID)?.metadata).toBeUndefined()
        expect((yield* SessionInput.find(database.db, saved.inputID))?.promotedSeq).toBeDefined()
        expect(yield* jobs.list()).toHaveLength(0)
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })
})
