import { describe, expect, test } from "bun:test"
import path from "node:path"
import { DateTime, Deferred, Effect } from "effect"
import { Model } from "@opencode-ai/schema/model"
import { Project } from "@opencode-ai/schema/project"
import { Provider } from "@opencode-ai/schema/provider"
import { BackgroundJob } from "../src/background-job"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Global } from "../src/global"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionInputTable, SessionTable } from "../src/session/sql"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TaskOutputTool } from "../src/tool/task-output"
import { TaskStopTool } from "../src/tool/task-stop"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

const model = { id: Model.ID.make("fixture"), providerID: Provider.ID.make("test") }
const guard = { snapshot: "authorized", current: () => "authorized" }
const states = ["completed", "failed", "cancelled", "preparing", "running", "closing", "settlement_failed"] as const

function fixture(directory: string, state: typeof states[number]) {
  const layer = AppNodeBuilder.build(LayerNode.group([
    Database.node, EventV2.node, SessionProjector.node, BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node, TaskStopTool.node,
  ]), [
    [Database.node, Database.layerFromPath(path.join(directory, "recovery.sqlite"))],
    [Global.node, Global.layerWith({ data: directory, config: path.join(directory, "config") })],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
  ])
  const services = Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const jobs = yield* BackgroundJob.Service
    const registry = yield* ToolRegistry.Service
    return { db: database.db, events, jobs, registry }
  })
  return {
    run: <A>(body: (ctx: Effect.Success<typeof services>) => Effect.Effect<A, unknown>) =>
      services.pipe(Effect.flatMap(body), Effect.provide(layer), Effect.scoped, Effect.runPromise),
    seed: (ctx: Effect.Success<typeof services>) => Effect.gen(function* () {
      const parentSessionID = SessionSchema.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* ctx.db.insert(ProjectTable).values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] }).run()
      yield* ctx.db.insert(SessionTable).values({
        id: parentSessionID, project_id: Project.ID.global, slug: "parent", directory, title: "Parent", version: "test",
      }).run()
      yield* ctx.events.publish(SessionEvent.Step.Started, {
        sessionID: parentSessionID, assistantMessageID, agent: "general", model, timestamp: DateTime.makeUnsafe(0),
      })
      const input: SessionAgentTask.Reservation = {
        source: { parentSessionID, assistantMessageID, toolCallID: "original-task" },
        prompt: Prompt.make({ text: "Inspect the parser and return its report." }), delivery: "steer", guard,
        name: "parser-review", description: "Review parser", agent: "general", query: {},
      }
      const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, input)
      yield* ctx.db.insert(SessionTable).values({
        id: reserved.task.childID, parent_id: parentSessionID, project_id: Project.ID.global,
        slug: "child", directory, title: "Child", version: "test",
      }).run()
      if (state !== "preparing") {
        yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...input, taskID: reserved.task.taskID })
        yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, reserved.task.childID, Number.MAX_SAFE_INTEGER)
      }
      if (state !== "preparing" && state !== "running") {
        const resultMessageID = SessionMessage.ID.create()
        const status = state === "failed" || state === "cancelled" ? state : "completed"
        yield* ctx.events.publish(SessionEvent.Step.Started, {
          sessionID: reserved.task.childID, assistantMessageID: resultMessageID, agent: "general", model, timestamp: DateTime.makeUnsafe(10),
        })
        yield* ctx.events.publish(SessionEvent.Text.Started, {
          sessionID: reserved.task.childID, assistantMessageID: resultMessageID, textID: "report", timestamp: DateTime.makeUnsafe(11),
        })
        yield* ctx.events.publish(SessionEvent.Text.Ended, {
          sessionID: reserved.task.childID, assistantMessageID: resultMessageID, textID: "report", text: "Saved parser report", timestamp: DateTime.makeUnsafe(12),
        })
        yield* ctx.events.publish(SessionEvent.Step.Ended, {
          sessionID: reserved.task.childID, assistantMessageID: resultMessageID, finish: "stop", timestamp: DateTime.makeUnsafe(13),
          cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: reserved.task.taskID,
          outcome: { status, reason: status === "failed" ? "provider-failed" : status === "cancelled" ? "user-stop" : "completed",
            text: "Saved parser report", resultMessageID, inputIDs: [reserved.receipt.inputID] },
        })
        if (state === "settlement_failed") yield* SessionAgentTask.recordDeliveryError(ctx.db, ctx.events, {
          taskID: reserved.task.taskID, error: "Saved settlement failed",
        })
        if (state !== "closing" && state !== "settlement_failed") yield* SessionAgentTask.settle(ctx.db, ctx.events, {
          taskID: reserved.task.taskID,
          notification: { id: SessionMessage.ID.make(`msg_task_notification_${reserved.task.taskID}`), parentSessionID,
            prompt: Prompt.make({ text: "<task-notification>Saved parser report</task-notification>" }) },
        })
      }
      // A first process has a job entry; the second process must work without it.
      yield* ctx.jobs.start({ id: reserved.task.taskID, type: "task", metadata: { parentSessionId: parentSessionID }, run: Effect.succeed("old process") })
      yield* ctx.jobs.wait({ id: reserved.task.taskID })
      const saved = yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)
      if (!saved) return yield* Effect.die("Task was not saved")
      return { task: saved, jobs: ctx.jobs }
    }),
  }
}

describe("TaskOutput durable ordinary Task recovery", () => {
  test.each([...states])("TaskStop diagnoses saved %s without cancelling or settling orphaned work", async (state) => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, state)
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      expect(ctx.jobs).not.toBe(first.jobs)
      expect(yield* ctx.jobs.get(first.task.taskID)).toBeUndefined()
      const events = yield* ctx.db.select().from(EventTable).all()
      const inputs = yield* ctx.db.select().from(SessionInputTable).all()
      const result = yield* settleTool(ctx.registry, {
        sessionID: first.task.source.parentSessionID, ...toolIdentity,
        call: { type: "tool-call", id: "stop-saved-task", name: "TaskStop", input: { task_id: first.task.taskID } },
      })
      if (first.task.outcome) {
        expect(result.output?.structured).toEqual({ task_id: first.task.taskID, stopped: false })
        expect(result.result).toEqual({ type: "text", value: expect.stringContaining("No live execution was stopped") })
      } else {
        expect(result.result).toEqual({ type: "error", value: expect.stringContaining("no live execution owner") })
        expect(result.result.value).toContain("remains unsettled")
        expect(result.output).toBeUndefined()
      }
      expect(yield* ctx.jobs.list()).toEqual([])
      expect(yield* SessionAgentTask.get(ctx.db, first.task.taskID)).toEqual(first.task)
      expect(yield* ctx.db.select().from(EventTable).all()).toEqual(events)
      expect(yield* ctx.db.select().from(SessionInputTable).all()).toEqual(inputs)
    }))
  }, 30_000)

  test("TaskStop hides saved records from unrelated Sessions and never falls back past a different live owner", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, "running")
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      for (const target of [
        { sessionID: SessionSchema.ID.create(), taskID: first.task.taskID },
        { sessionID: first.task.childID, taskID: first.task.taskID },
        { sessionID: first.task.source.parentSessionID, taskID: "missing-stop-task" },
      ]) {
        const result = yield* settleTool(ctx.registry, { sessionID: target.sessionID, ...toolIdentity,
          call: { type: "tool-call", id: "unauthorized-stop", name: "TaskStop", input: { task_id: target.taskID } } })
        expect(result.result).toEqual({ type: "error", value: `Unknown task: ${target.taskID}` })
        expect(result.output).toBeUndefined()
      }
      yield* ctx.jobs.start({ id: first.task.taskID, type: "task", metadata: { parentSessionId: "ses_other_owner" }, run: Effect.never })
      const result = yield* settleTool(ctx.registry, { sessionID: first.task.source.parentSessionID, ...toolIdentity,
        call: { type: "tool-call", id: "wrong-live-stop", name: "TaskStop", input: { task_id: first.task.taskID } } })
      expect(result.result).toEqual({ type: "error", value: `Unknown task: ${first.task.taskID}` })
      expect((yield* ctx.jobs.get(first.task.taskID))?.status).toBe("running")
      expect(yield* SessionAgentTask.get(ctx.db, first.task.taskID)).toEqual(first.task)
    }))
  }, 30_000)

  test.each([...states])("reads %s after recreating the BackgroundJob runtime over the existing database", async (state) => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, state)
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      expect(ctx.jobs).not.toBe(first.jobs)
      expect(yield* ctx.jobs.get(first.task.taskID)).toBeUndefined()
      const events = yield* ctx.db.select().from(EventTable).all()
      const inputs = yield* ctx.db.select().from(SessionInputTable).all()
      for (const block of [false, true]) {
        const result = yield* settleTool(ctx.registry, {
          sessionID: first.task.source.parentSessionID, ...toolIdentity,
          call: { type: "tool-call", id: `recovered-${block}`, name: "TaskOutput", input: { task_id: first.task.taskID, block, timeout: 1 } },
        })
        if (first.task.outcome) {
          expect(result.output?.structured).toMatchObject({
            retrieval_status: "success", task: { task_id: first.task.taskID, task_type: "local_agent",
              status: first.task.outcome.status === "cancelled" ? "killed" : first.task.outcome.status, description: "Review parser", output: "Saved parser report",
              result: "Saved parser report", prompt: "Inspect the parser and return its report.",
              ...(state === "failed" ? { error: "provider-failed" } : {}),
              ...(state === "settlement_failed" ? { error: expect.stringContaining("Saved settlement failed") } : {}) },
          })
          expect(result.result).toEqual({ type: "text", value: expect.stringContaining("Saved parser report") })
        }
        if (!first.task.outcome && !block) {
          expect(result.output?.structured).toMatchObject({ retrieval_status: "not_ready", task: {
            status: state === "closing" ? "settling" : state,
            error: state === "settlement_failed" ? "Saved settlement failed" : expect.stringContaining("No live execution owner"),
          } })
          expect((result.output?.structured as { task: object }).task).not.toHaveProperty("result")
        }
        if (!first.task.outcome && block)
          expect(result.result).toEqual({ type: "error", value: expect.stringContaining("remains unsettled") })
      }
      expect(yield* ctx.jobs.list()).toEqual([])
      expect(yield* SessionAgentTask.get(ctx.db, first.task.taskID)).toEqual(first.task)
      expect(yield* ctx.db.select().from(EventTable).all()).toEqual(events)
      expect(yield* ctx.db.select().from(SessionInputTable).all()).toEqual(inputs)
    }))
  }, 30_000)

  test("denies unrelated Sessions, the child itself and unknown task IDs without disclosing saved output", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, "completed")
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      for (const target of [
        { sessionID: SessionSchema.ID.create(), taskID: first.task.taskID },
        { sessionID: first.task.childID, taskID: first.task.taskID },
        { sessionID: first.task.source.parentSessionID, taskID: "missing-task" },
      ]) {
        const result = yield* settleTool(ctx.registry, { sessionID: target.sessionID, ...toolIdentity,
          call: { type: "tool-call", id: "unauthorized-read", name: "TaskOutput", input: { task_id: target.taskID, block: false } } })
        expect(result.result).toEqual({ type: "error", value: `Unknown task: ${target.taskID}` })
        expect(result.output).toBeUndefined()
      }
    }))
  }, 30_000)

  test("uses the live job and its ownership when a saved result has the same ID", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, "completed")
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      yield* ctx.jobs.start({ id: first.task.taskID, type: "task", metadata: { parentSessionId: first.task.source.parentSessionID }, run: Deferred.await(gate).pipe(Effect.as("live result")) })
      const pending = yield* settleTool(ctx.registry, { sessionID: first.task.source.parentSessionID, ...toolIdentity,
        call: { type: "tool-call", id: "live-read", name: "TaskOutput", input: { task_id: first.task.taskID, block: false } } })
      expect(pending.output?.structured).toMatchObject({ retrieval_status: "not_ready", task: { status: "running", output: "" } })
      yield* ctx.jobs.updateMetadata(first.task.taskID, { parentSessionId: "ses_foreign_owner" })
      const rejected = yield* settleTool(ctx.registry, { sessionID: first.task.source.parentSessionID, ...toolIdentity,
        call: { type: "tool-call", id: "wrong-live-owner", name: "TaskOutput", input: { task_id: first.task.taskID, block: false } } })
      expect(rejected.result).toEqual({ type: "error", value: `Unknown task: ${first.task.taskID}` })
      yield* Deferred.succeed(gate, undefined)
    }))
  }, 30_000)

  test("accepts an owned ordinary Agent ID for TaskOutput and TaskStop", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path, "running")
    const first = await env.run(env.seed)
    await env.run((ctx) => Effect.gen(function* () {
      yield* ctx.jobs.start({
        id: first.task.taskID,
        type: "task",
        metadata: { parentSessionId: first.task.source.parentSessionID, sessionId: first.task.childID },
        run: Effect.never,
      })
      const output = yield* settleTool(ctx.registry, {
        sessionID: first.task.source.parentSessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "read-by-agent-id",
          name: "TaskOutput",
          input: { task_id: first.task.childID, block: false },
        },
      })
      expect(output.output?.structured).toMatchObject({
        retrieval_status: "not_ready",
        task: { task_id: first.task.taskID, status: "running" },
      })
      const stopped = yield* settleTool(ctx.registry, {
        sessionID: first.task.source.parentSessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "stop-by-agent-id",
          name: "TaskStop",
          input: { task_id: first.task.childID },
        },
      })
      expect(stopped.output?.structured).toEqual({ task_id: first.task.taskID, stopped: true })
      expect((yield* ctx.jobs.get(first.task.taskID))?.status).toBe("cancelled")

      const unrelated = yield* settleTool(ctx.registry, {
        sessionID: SessionSchema.ID.create(),
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "unauthorized-agent-id",
          name: "TaskOutput",
          input: { task_id: first.task.childID, block: false },
        },
      })
      expect(unrelated.result).toEqual({ type: "error", value: `Unknown task: ${first.task.childID}` })
    }))
  }, 30_000)
})
