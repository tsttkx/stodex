import { describe, expect } from "bun:test"
import { asc, eq, sql } from "drizzle-orm"
import { Cause, DateTime, Effect, Exit } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import agentTaskMigration from "../src/database/migration/20260914143540_session-agent-task"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Project } from "@opencode-ai/schema/project"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { SessionSchema } from "../src/session/schema"
import { SessionProjector } from "../src/session/projector"
import {
  SessionAgentTaskTable,
  SessionAgentTaskInputTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
} from "../src/session/sql"
import { Prompt } from "../src/session/prompt"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))
const guard: SessionAgentTask.Guard = { snapshot: "authorized-v1", current: () => "authorized-v1" }
const model = { id: Model.ID.make("controlled"), providerID: Provider.ID.make("test") }
const setup = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const parentSessionID = SessionSchema.ID.create()
  const assistantMessageID = SessionMessage.ID.create()
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* database.db
    .insert(SessionTable)
    .values({
      id: parentSessionID,
      project_id: Project.ID.global,
      slug: "parent",
      directory: "/project",
      title: "Parent",
      version: "test",
    })
    .run()
  yield* events.publish(SessionEvent.Step.Started, {
    sessionID: parentSessionID,
    assistantMessageID,
    agent: "general",
    model,
    timestamp: DateTime.makeUnsafe(0),
  })
  const input: SessionAgentTask.Reservation = {
    source: { parentSessionID, assistantMessageID, toolCallID: "first-task" },
    prompt: Prompt.make({ text: "Inspect parser" }),
    delivery: "steer",
    guard,
    name: "parser",
    description: "Inspect parser",
    agent: "general",
    query: { maxTurns: 4 },
  }
  return { db: database.db, events, input }
})

const prepare = Effect.fn("test.prepare")(function* (ctx: Effect.Success<typeof setup>, task: SessionAgentTask.Task) {
  yield* ctx.db
    .insert(SessionTable)
    .values({
      id: task.childID,
      parent_id: task.source.parentSessionID,
      project_id: Project.ID.global,
      slug: "child",
      directory: "/project",
      title: "Child",
      version: "test",
    })
    .run()
})

const running = Effect.gen(function* () {
  const ctx = yield* setup
  const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input)
  yield* prepare(ctx, reserved.task)
  yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...ctx.input, taskID: reserved.task.taskID })
  return { ...ctx, task: reserved.task, receipt: reserved.receipt }
})

const failureReason = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "unexpected success"

describe("Session-owned ordinary Agent task ledger", () => {
  it.effect("rejects mismatched task aggregates and receipt payloads before projecting input", () =>
    Effect.gen(function* () {
      const ctx = yield* setup
      const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input)
      yield* prepare(ctx, reserved.task)
      expect(
        failureReason(
          yield* ctx.events
            .publish(SessionEvent.PromptAdmitted, {
              sessionID: reserved.task.childID,
              messageID: reserved.receipt.inputID,
              timestamp: DateTime.makeUnsafe(1),
              prompt: Prompt.make({ text: "Forged instruction" }),
              delivery: ctx.input.delivery,
              agentTask: reserved.receipt,
            })
            .pipe(Effect.exit),
        ),
      ).toContain("input-provenance")
      expect(yield* SessionInput.find(ctx.db, reserved.receipt.inputID)).toBeUndefined()
      expect(
        failureReason(
          yield* ctx.events
            .publish(SessionEvent.AgentTask.Claimed, {
              sessionID: ctx.input.source.parentSessionID,
              taskID: reserved.task.taskID,
              outcome: { status: "cancelled", reason: "wrong-child" },
              timestamp: DateTime.makeUnsafe(2),
            })
            .pipe(Effect.exit),
        ),
      ).toContain("child-provenance")
      expect((yield* SessionAgentTask.get(ctx.db, reserved.task.taskID))?.state).toBe("preparing")
    }),
  )

  it.effect("reserves one identity under concurrent precise retries and rejects changed content and target", () =>
    Effect.gen(function* () {
      const ctx = yield* setup
      const results = yield* Effect.all(
        [
          SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input),
          SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input),
        ],
        { concurrency: "unbounded" },
      )
      expect(results[0].task.taskID).toBe(results[1].task.taskID)
      expect(results[0].receipt.inputID).toBe(results[1].receipt.inputID)
      expect(results.filter((item) => !item.replayed)).toHaveLength(1)
      expect(yield* ctx.db.select().from(SessionAgentTaskTable).all()).toHaveLength(1)
      expect(yield* ctx.db.select().from(SessionAgentTaskInputTable).all()).toHaveLength(1)
      expect((yield* SessionAgentTask.findSource(ctx.db, ctx.input.source))?.taskID).toBe(results[0].task.taskID)
      for (const changed of [
        { prompt: Prompt.make({ text: "Different task" }) },
        { delivery: "queue" as const },
        { childID: SessionSchema.ID.create() },
        { name: "different-name" },
        { description: "Different description" },
        { agent: "explore" },
        { parentAgent: "different-parent" },
        { query: { maxTurns: 7 } },
        { query: { ...ctx.input.query, maxOutputTokens: 100 } },
        { query: { ...ctx.input.query, model } },
      ])
        expect(
          failureReason(
            yield* SessionAgentTask.reserve(ctx.db, ctx.events, { ...ctx.input, ...changed }).pipe(Effect.exit),
          ),
        ).toContain("source-conflict")
    }),
  )

  for (const contextMode of [undefined, "fresh", "fork"] as const)
    it.effect(
      `preserves ${contextMode ?? "legacy"} context mode through admission, durable replay, and exact retries`,
      () =>
        Effect.gen(function* () {
          const ctx = yield* setup
          const input = {
            ...ctx.input,
            query: { ...ctx.input.query, ...(contextMode === undefined ? {} : { contextMode }) },
          }
          const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, input)
          yield* prepare(ctx, reserved.task)
          const admitted = yield* SessionAgentTask.admit(ctx.db, ctx.events, {
            ...input,
            taskID: reserved.task.taskID,
          })
          expect(admitted.task.query).toEqual(input.query)
          expect(admitted.task.state).toBe("running")
          const saved = yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)
          if (!saved) return yield* Effect.die("Admitted task was not persisted")
          const records = (yield* ctx.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, reserved.task.childID))
            .orderBy(asc(EventTable.seq))
            .all()).map((row) => ({
            id: row.id,
            aggregateID: row.aggregate_id,
            seq: row.seq,
            type: row.type,
            data: row.data,
          }))
          expect(records).toHaveLength(2)
          expect(records[0]?.data).toMatchObject({ task: { query: input.query } })

          yield* ctx.db
            .delete(SessionAgentTaskTable)
            .where(eq(SessionAgentTaskTable.task_id, reserved.task.taskID))
            .run()
          yield* ctx.db.delete(SessionTable).where(eq(SessionTable.id, reserved.task.childID)).run()
          yield* ctx.events.remove(reserved.task.childID)
          yield* ctx.events.replay(records[0]!)
          yield* prepare(ctx, reserved.task)
          yield* ctx.events.replayAll(records.slice(1))
          expect(yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)).toEqual(saved)
          expect((yield* SessionInput.find(ctx.db, reserved.receipt.inputID))?.agentTaskID).toBe(reserved.task.taskID)

          for (const retryMode of [undefined, "fresh", "fork"] as const) {
            const retry = {
              ...ctx.input,
              query: { ...ctx.input.query, ...(retryMode === undefined ? {} : { contextMode: retryMode }) },
            }
            if ((contextMode ?? "fork") !== (retryMode ?? "fork")) {
              expect(
                failureReason(yield* SessionAgentTask.reserve(ctx.db, ctx.events, retry).pipe(Effect.exit)),
              ).toContain("source-conflict")
              continue
            }
            const replayed = yield* SessionAgentTask.reserve(ctx.db, ctx.events, retry)
            expect(replayed.replayed).toBe(true)
            expect(replayed.task).toEqual(saved)
            expect(replayed.receipt).toEqual(reserved.receipt)
          }
          expect(yield* ctx.db.select().from(SessionAgentTaskTable).all()).toHaveLength(1)
          expect(yield* SessionAgentTask.inputs(ctx.db, reserved.task.taskID)).toEqual([reserved.receipt])
          expect(yield* EventV2.latestSequence(ctx.db, reserved.task.childID)).toBe(records.at(-1)!.seq)
          expect(yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)).toEqual(saved)
        }),
    )

  it.effect("replays settled preparation failure without preparing or admitting again", () =>
    Effect.gen(function* () {
      const ctx = yield* setup
      const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input)
      yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: reserved.task.taskID,
        outcome: { status: "failed", reason: "prepare-failed" },
      })
      yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: reserved.task.taskID })
      const retry = yield* SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input)
      expect(retry.replayed).toBe(true)
      expect(retry.task.state).toBe("settled")
      expect(retry.task.outcome?.reason).toBe("prepare-failed")
      expect(
        (yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...ctx.input, taskID: retry.task.taskID })).task.state,
      ).toBe("settled")
      expect(yield* SessionInput.find(ctx.db, retry.receipt.inputID)).toBeUndefined()
    }),
  )

  it.effect("atomically validates permission versions and reconciles an uncertain committed admission", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      const input = { ...ctx.input, taskID: ctx.task.taskID, source: { ...ctx.input.source, toolCallID: "followup" } }
      const rejected = yield* SessionAgentTask.admit(ctx.db, ctx.events, {
        ...input,
        guard: { snapshot: "authorized-v1", current: () => "authorized-v2" },
      }).pipe(Effect.exit)
      expect(failureReason(rejected)).toContain("authorization-changed")
      expect(yield* SessionAgentTask.findSource(ctx.db, input.source)).toBeUndefined()
      expect(yield* SessionAgentTask.inputs(ctx.db, ctx.task.taskID)).toHaveLength(1)
      const publish: EventV2.Interface["publish"] = (definition, data, options) =>
        ctx.events
          .publish(definition, data, options)
          .pipe(Effect.andThen(Effect.die("lost acknowledgement after commit")))
      const admitted = yield* SessionAgentTask.admit(ctx.db, { ...ctx.events, publish }, input)
      expect(admitted.replayed).toBe(true)
      const retry = yield* SessionAgentTask.admit(ctx.db, ctx.events, input)
      expect(retry.replayed).toBe(true)
      expect(retry.receipt).toEqual(admitted.receipt)
      expect((yield* SessionInput.find(ctx.db, retry.receipt.inputID))?.agentTaskID).toBe(ctx.task.taskID)
      expect(yield* SessionAgentTask.inputs(ctx.db, ctx.task.taskID)).toHaveLength(2)
      const reservedRetry = yield* SessionAgentTask.reserve(ctx.db, ctx.events, {
        ...input,
        description: "A later steer description is not the original task description",
      })
      expect(reservedRetry.replayed).toBe(true)
      expect(reservedRetry.receipt).toEqual(admitted.receipt)
      expect(reservedRetry.task.query).toEqual(ctx.task.query)
    }),
  )

  it.effect("checks database permission state inside the same admission transaction", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      const input = {
        ...ctx.input,
        taskID: ctx.task.taskID,
        source: { ...ctx.input.source, toolCallID: "changed-permission" },
        guard: {
          snapshot: "authorized-v1",
          current: () =>
            ctx.db
              .select()
              .from(SessionTable)
              .where(eq(SessionTable.id, ctx.input.source.parentSessionID))
              .get()
              .pipe(
                Effect.orDie,
                Effect.map((row) => (row?.title === "Parent" ? "authorized-v1" : "authorized-v2")),
              ),
        },
      }
      yield* ctx.events.project(SessionEvent.PromptAdmitted, () =>
        ctx.db
          .update(SessionTable)
          .set({ title: "Permission changed" })
          .where(eq(SessionTable.id, ctx.input.source.parentSessionID))
          .run()
          .pipe(Effect.orDie, Effect.asVoid),
      )
      expect(failureReason(yield* SessionAgentTask.admit(ctx.db, ctx.events, input).pipe(Effect.exit))).toContain(
        "authorization-changed",
      )
      expect(yield* SessionAgentTask.findSource(ctx.db, input.source)).toBeUndefined()
      expect(
        (yield* ctx.db.select().from(SessionTable).where(eq(SessionTable.id, ctx.input.source.parentSessionID)).get())
          ?.title,
      ).toBe("Parent")
    }),
  )

  it.effect("settles only a real current-task assistant and refuses a previous task result", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, ctx.task.childID, Number.MAX_SAFE_INTEGER)
      const resultMessageID = SessionMessage.ID.create()
      yield* ctx.events.publish(SessionEvent.Step.Started, {
        sessionID: ctx.task.childID,
        assistantMessageID: resultMessageID,
        agent: "general",
        model,
        timestamp: DateTime.makeUnsafe(10),
      })
      const outcome: SessionAgentTask.Outcome = {
        status: "completed",
        reason: "completed",
        resultMessageID,
        text: "Parser inspected",
        inputIDs: [ctx.receipt.inputID],
      }
      expect(
        failureReason(
          yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome }).pipe(Effect.exit),
        ),
      ).toContain("not-final-result")
      yield* ctx.events.publish(SessionEvent.Text.Started, {
        sessionID: ctx.task.childID,
        assistantMessageID: resultMessageID,
        textID: "final-text",
        timestamp: DateTime.makeUnsafe(11),
      })
      yield* ctx.events.publish(SessionEvent.Text.Ended, {
        sessionID: ctx.task.childID,
        assistantMessageID: resultMessageID,
        textID: "final-text",
        text: "Parser inspected",
        timestamp: DateTime.makeUnsafe(12),
      })
      yield* ctx.events.publish(SessionEvent.Step.Ended, {
        sessionID: ctx.task.childID,
        assistantMessageID: resultMessageID,
        finish: "stop",
        timestamp: DateTime.makeUnsafe(13),
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      expect(
        failureReason(
          yield* SessionAgentTask.claim(ctx.db, ctx.events, {
            taskID: ctx.task.taskID,
            outcome: { ...outcome, inputIDs: [SessionMessage.ID.create()] },
          }).pipe(Effect.exit),
        ),
      ).toContain("input-range")
      expect(
        (yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { ...outcome, inputIDs: [] },
        })).claimed,
      ).toBe(false)
      const reportID = SessionMessage.ID.create()
      yield* SessionInput.admit(ctx.db, ctx.events, {
        id: reportID, sessionID: ctx.task.childID, delivery: "steer",
        prompt: Prompt.make({ text: "Late report: verify the parser caller" }),
      })
      expect((yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome })).claimed).toBe(false)
      yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, ctx.task.childID, Number.MAX_SAFE_INTEGER)
      expect((yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome })).claimed).toBe(
        true,
      )
      yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })
      const input = { ...ctx.input, childID: ctx.task.childID, source: { ...ctx.input.source, toolCallID: "new-task" } }
      const next = yield* SessionAgentTask.reserve(ctx.db, ctx.events, input)
      yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...input, taskID: next.task.taskID })
      yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, ctx.task.childID, Number.MAX_SAFE_INTEGER)
      expect(
        failureReason(
          yield* SessionAgentTask.claim(ctx.db, ctx.events, {
            taskID: next.task.taskID,
            outcome: { ...outcome, inputIDs: [next.receipt.inputID] },
          }).pipe(Effect.exit),
        ),
      ).toContain("result-provenance")
    }),
  )

  it.effect("rejects completion with pending inputs and cancels every accepted steer before releasing the child", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      const followup = {
        ...ctx.input,
        taskID: ctx.task.taskID,
        source: { ...ctx.input.source, toolCallID: "followup" },
      }
      const admitted = yield* SessionAgentTask.admit(ctx.db, ctx.events, followup)
      expect(
        (yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { status: "completed", reason: "stop" },
        })).claimed,
      ).toBe(false)
      const stop = yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: ctx.task.taskID,
        outcome: { status: "cancelled", reason: "user-stop" },
      })
      expect(stop.claimed).toBe(true)
      expect((yield* SessionInput.find(ctx.db, ctx.receipt.inputID))?.cancelledSeq).toBeDefined()
      expect((yield* SessionInput.find(ctx.db, admitted.receipt.inputID))?.cancelledSeq).toBeDefined()
      expect(yield* SessionInput.hasPending(ctx.db, ctx.task.childID, "steer")).toBe(false)
      expect(yield* SessionInput.nextPending(ctx.db, ctx.task.childID, "steer")).toBeUndefined()
      expect(
        yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, ctx.task.childID, Number.MAX_SAFE_INTEGER),
      ).toEqual([])
      const next = { ...ctx.input, childID: ctx.task.childID, source: { ...ctx.input.source, toolCallID: "next-task" } }
      expect(failureReason(yield* SessionAgentTask.reserve(ctx.db, ctx.events, next).pipe(Effect.exit))).toContain(
        "child-active",
      )
      expect(
        failureReason(
          yield* SessionAgentTask.admit(ctx.db, ctx.events, {
            ...followup,
            source: { ...followup.source, toolCallID: "too-late" },
          }).pipe(Effect.exit),
        ),
      ).toContain("sealed")
      yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })
      const reused = yield* SessionAgentTask.reserve(ctx.db, ctx.events, next)
      expect(reused.task.childID).toBe(ctx.task.childID)
      expect(reused.task.taskID).not.toBe(ctx.task.taskID)
      expect((yield* SessionAgentTask.latest(ctx.db, ctx.task.childID))?.taskID).toBe(reused.task.taskID)
      expect(
        (yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { status: "cancelled", reason: "old-stop" },
        })).claimed,
      ).toBe(false)
      expect((yield* SessionAgentTask.active(ctx.db, ctx.task.childID))?.taskID).toBe(reused.task.taskID)
    }),
  )

  it.effect("serializes admission and stop in the actual transaction and excludes a cancelled stale promotion", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      const followup = { ...ctx.input, taskID: ctx.task.taskID, source: { ...ctx.input.source, toolCallID: "race" } }
      const results = yield* Effect.all(
        [
          SessionAgentTask.admit(ctx.db, ctx.events, followup).pipe(Effect.exit),
          SessionAgentTask.claim(ctx.db, ctx.events, {
            taskID: ctx.task.taskID,
            outcome: { status: "cancelled", reason: "stop" },
          }).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      )
      expect(Exit.isSuccess(results[1])).toBe(true)
      const receipt = yield* SessionAgentTask.findSource(ctx.db, followup.source)
      if (receipt) expect((yield* SessionInput.find(ctx.db, receipt.inputID))?.cancelledSeq).toBeDefined()
      if (!receipt) expect(failureReason(results[0])).toContain("sealed")
      const promoted = yield* ctx.events
        .publish(SessionEvent.Prompted, {
          sessionID: ctx.task.childID,
          messageID: ctx.receipt.inputID,
          prompt: ctx.input.prompt,
          delivery: "steer",
          timestamp: DateTime.makeUnsafe(0),
        })
        .pipe(Effect.exit)
      expect(failureReason(promoted)).toContain("LifecycleConflict")
      expect(
        yield* ctx.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, ctx.receipt.inputID)).get(),
      ).toBeUndefined()
    }),
  )

  it.effect("keeps the unique candidate sealed after a terminal persistence failure and retries only settlement", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      const outcome: SessionAgentTask.Outcome = { status: "failed", reason: "provider-error", text: "partial result" }
      yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome })
      yield* ctx.db.run(
        "CREATE TRIGGER fail_task_settlement BEFORE UPDATE ON session_agent_task WHEN NEW.state = 'settled' BEGIN SELECT RAISE(ABORT, 'injected-settle-failure'); END",
      )
      expect(
        failureReason(
          yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID }).pipe(Effect.exit),
        ),
      ).toContain("injected-settle-failure")
      yield* SessionAgentTask.recordDeliveryError(ctx.db, ctx.events, {
        taskID: ctx.task.taskID,
        error: "injected-settle-failure",
      })
      const saved = yield* SessionAgentTask.get(ctx.db, ctx.task.taskID)
      expect(saved?.state).toBe("closing")
      expect(saved?.outcome).toEqual(outcome)
      expect(saved?.deliveryError).toBe("injected-settle-failure")
      expect(
        (yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { status: "cancelled", reason: "late-stop" },
        })).claimed,
      ).toBe(false)
      yield* ctx.db.run("DROP TRIGGER fail_task_settlement")
      expect((yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })).outcome).toEqual(outcome)
      expect(yield* SessionAgentTask.active(ctx.db, ctx.task.childID)).toBeUndefined()
    }),
  )

  it.effect("rolls back sealing when cancellation persistence fails, then retries the same accepted input", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      yield* ctx.db.run(
        "CREATE TRIGGER fail_task_cancel BEFORE UPDATE ON session_input WHEN NEW.cancelled_seq IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected-cancel-failure'); END",
      )
      expect(
        failureReason(
          yield* SessionAgentTask.claim(ctx.db, ctx.events, {
            taskID: ctx.task.taskID,
            outcome: { status: "cancelled", reason: "stop" },
          }).pipe(Effect.exit),
        ),
      ).toContain("injected-cancel-failure")
      expect((yield* SessionAgentTask.get(ctx.db, ctx.task.taskID))?.state).toBe("running")
      expect((yield* SessionInput.find(ctx.db, ctx.receipt.inputID))?.cancelledSeq).toBeUndefined()
      yield* ctx.db.run("DROP TRIGGER fail_task_cancel")
      expect(
        (yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { status: "cancelled", reason: "stop" },
        })).claimed,
      ).toBe(true)
      expect((yield* SessionInput.find(ctx.db, ctx.receipt.inputID))?.cancelledSeq).toBeDefined()
    }),
  )

  it.effect("acknowledges completion before delivery and isolates a resumed child from old notification retries", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: ctx.task.taskID, outcome: { status: "failed", reason: "controlled-error", text: "Partial answer" },
      })
      expect((yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })).state).toBe("settled")
      expect(yield* SessionAgentTask.active(ctx.db, ctx.task.childID)).toBeUndefined()
      const notification: SessionAgentTask.Notification = {
        id: SessionMessage.ID.make(`msg_task_notification_${ctx.task.taskID}`),
        parentSessionID: ctx.task.source.parentSessionID,
        prompt: Prompt.make({ text: "Child failed: controlled-error" }),
      }
      yield* ctx.db.run("CREATE TRIGGER fail_late_notification BEFORE INSERT ON session_input WHEN NEW.agent_task_id IS NULL BEGIN SELECT RAISE(ABORT, 'notification-unavailable'); END")
      expect(failureReason(yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification }).pipe(Effect.exit)))
        .toContain("notification-unavailable")
      yield* SessionAgentTask.recordDeliveryError(ctx.db, ctx.events, { taskID: ctx.task.taskID, error: "notification-unavailable" })
      const resumed = yield* SessionAgentTask.reserve(ctx.db, ctx.events, {
        ...ctx.input, childID: ctx.task.childID,
        source: { ...ctx.input.source, toolCallID: "resume-during-notification" },
        prompt: Prompt.make({ text: "Continue with the same child" }),
      })
      expect(resumed.task.taskID).not.toBe(ctx.task.taskID)
      yield* ctx.db.run("DROP TRIGGER fail_late_notification")
      yield* Effect.all([
        SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification }),
        SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification }),
      ], { concurrency: "unbounded" })
      expect((yield* SessionAgentTask.get(ctx.db, ctx.task.taskID))?.deliveryError).toBeUndefined()
      expect((yield* SessionAgentTask.latest(ctx.db, ctx.task.childID))?.taskID).toBe(resumed.task.taskID)
      expect((yield* SessionAgentTask.active(ctx.db, ctx.task.childID))?.taskID).toBe(resumed.task.taskID)
      expect(yield* ctx.db.select().from(SessionInputTable).where(eq(SessionInputTable.id, notification.id)).all()).toHaveLength(1)
      expect((yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })).notification).toEqual(notification)
      expect(failureReason(yield* SessionAgentTask.settle(ctx.db, ctx.events, {
        taskID: ctx.task.taskID, notification: { ...notification, prompt: Prompt.make({ text: "Conflicting result" }) },
      }).pipe(Effect.exit))).toContain("notification-conflict")
    }),
  )

  for (const failedWrite of ["settlement", "notification"] as const)
    it.effect(`atomically rolls back ${failedWrite} failure and publishes only the complete settlement pair`, () =>
      Effect.gen(function* () {
        const ctx = yield* running
        yield* SessionAgentTask.claim(ctx.db, ctx.events, {
          taskID: ctx.task.taskID,
          outcome: { status: "failed", reason: "controlled-error", text: "Partial answer" },
        })
        const notification: SessionAgentTask.Notification = {
          id: SessionMessage.ID.make(`msg_task_notification_${ctx.task.taskID}`),
          parentSessionID: ctx.task.source.parentSessionID,
          prompt: Prompt.make({ text: "Child failed: controlled-error" }),
          metadata: { origin: { kind: "task-notification" }, taskNotification: true },
        }
        const before = yield* EventV2.latestSequence(ctx.db, notification.parentSessionID)
        const observed: { state: string | undefined; inputID: string | undefined }[] = []
        yield* ctx.events.listen((event) =>
          Effect.gen(function* () {
            if (event.type !== SessionEvent.AgentTask.Settled.type) return
            observed.push({
              state: (yield* SessionAgentTask.get(ctx.db, ctx.task.taskID))?.state,
              inputID: (yield* SessionInput.find(ctx.db, notification.id))?.id,
            })
          }),
        )
        yield* ctx.db.run(
          failedWrite === "settlement"
            ? "CREATE TRIGGER fail_atomic_settle BEFORE UPDATE ON session_agent_task WHEN NEW.state = 'settled' BEGIN SELECT RAISE(ABORT, 'injected-atomic-failure'); END"
            : "CREATE TRIGGER fail_atomic_settle BEFORE INSERT ON session_input WHEN NEW.agent_task_id IS NULL BEGIN SELECT RAISE(ABORT, 'injected-atomic-failure'); END",
        )
        expect(
          failureReason(
            yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification }).pipe(
              Effect.exit,
            ),
          ),
        ).toContain("injected-atomic-failure")
        expect((yield* SessionAgentTask.get(ctx.db, ctx.task.taskID))?.state).toBe("closing")
        expect(yield* SessionInput.find(ctx.db, notification.id)).toBeUndefined()
        expect(yield* EventV2.latestSequence(ctx.db, notification.parentSessionID)).toBe(before)
        expect(observed).toEqual([])
        yield* ctx.db.run("DROP TRIGGER fail_atomic_settle")
        const publish: EventV2.Interface["publish"] = (definition, data, options) =>
          ctx.events
            .publish(definition, data, options)
            .pipe(Effect.andThen(Effect.die("lost acknowledgement after commit")))
        const settled = yield* SessionAgentTask.settle(
          ctx.db,
          { ...ctx.events, publish },
          { taskID: ctx.task.taskID, notification },
        )
        expect(settled.state).toBe("settled")
        expect(settled.notification).toEqual(notification)
        expect(observed).toEqual([{ state: "settled", inputID: notification.id }])
        expect((yield* SessionInput.find(ctx.db, notification.id))?.admittedSeq).toBe(before + 1)
        expect(
          (yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification })).state,
        ).toBe("settled")
        expect(observed).toHaveLength(1)
        expect(yield* EventV2.latestSequence(ctx.db, notification.parentSessionID)).toBe(before + 1)
        expect(
          failureReason(
            yield* SessionAgentTask.settle(ctx.db, ctx.events, {
              taskID: ctx.task.taskID,
              notification: { ...notification, prompt: Prompt.make({ text: "A different outcome" }) },
            }).pipe(Effect.exit),
          ),
        ).toContain("notification-conflict")
      }),
    )

  it.effect("rejects conflicting notification identities without settling the task", () =>
    Effect.gen(function* () {
      const ctx = yield* running
      yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: ctx.task.taskID,
        outcome: { status: "cancelled", reason: "stop" },
      })
      const notification: SessionAgentTask.Notification = {
        id: SessionMessage.ID.make(`msg_task_notification_${ctx.task.taskID}`),
        parentSessionID: ctx.task.source.parentSessionID,
        prompt: Prompt.make({ text: "Stopped" }),
      }
      expect(
        failureReason(
          yield* SessionAgentTask.settle(ctx.db, ctx.events, {
            taskID: ctx.task.taskID,
            notification: { ...notification, parentSessionID: ctx.task.childID },
          }).pipe(Effect.exit),
        ),
      ).toContain("notification-provenance")
      yield* SessionInput.admit(ctx.db, ctx.events, {
        id: notification.id,
        sessionID: notification.parentSessionID,
        prompt: Prompt.make({ text: "Unrelated existing input" }),
        delivery: "steer",
      })
      expect(
        failureReason(
          yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification }).pipe(
            Effect.exit,
          ),
        ),
      ).toContain("LifecycleConflict")
      expect((yield* SessionAgentTask.get(ctx.db, ctx.task.taskID))?.state).toBe("closing")
      expect((yield* SessionInput.find(ctx.db, notification.id))?.prompt).toEqual(
        Prompt.make({ text: "Unrelated existing input" }),
      )
    }),
  )

  for (const staged of [false, true])
  it.effect(`replays ${staged ? "separate completion and notification" : "atomic settlement"} using the parent sequence`, () =>
    Effect.gen(function* () {
      const ctx = yield* running
      yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: ctx.task.taskID,
        outcome: { status: "cancelled", reason: "stop" },
      })
      const notification: SessionAgentTask.Notification = {
        id: SessionMessage.ID.make(`msg_task_notification_${ctx.task.taskID}`),
        parentSessionID: ctx.task.source.parentSessionID,
        prompt: Prompt.make({ text: "Stopped" }),
      }
      if (staged) yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })
      const saved = yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID, notification })
      const savedInput = yield* SessionInput.find(ctx.db, notification.id)
      const records = (yield* ctx.db
        .select()
        .from(EventTable)
        .orderBy(asc(sql`rowid`))
        .all()).map((row) => ({
        id: row.id,
        aggregateID: row.aggregate_id,
        seq: row.seq,
        type: row.type,
        data: row.data,
      }))
      yield* ctx.db.delete(SessionAgentTaskTable).where(eq(SessionAgentTaskTable.task_id, ctx.task.taskID)).run()
      yield* ctx.db.delete(SessionTable).where(eq(SessionTable.id, ctx.task.childID)).run()
      yield* ctx.db
        .delete(SessionInputTable)
        .where(eq(SessionInputTable.session_id, notification.parentSessionID))
        .run()
      yield* ctx.db
        .delete(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, notification.parentSessionID))
        .run()
      yield* ctx.events.remove(ctx.task.childID)
      yield* ctx.events.remove(notification.parentSessionID)
      // Restore the two Session histories in original commit order, with the same prepared child boundary.
      yield* ctx.events.replay(records[0]!)
      yield* ctx.events.replay(records[1]!)
      yield* prepare(ctx, ctx.task)
      for (const record of records.slice(2)) yield* ctx.events.replay(record)
      expect(yield* SessionAgentTask.get(ctx.db, ctx.task.taskID)).toEqual(saved)
      expect(yield* SessionInput.find(ctx.db, notification.id)).toEqual(savedInput)
      expect(yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, notification.parentSessionID, 0)).toEqual([])
      expect(
        (yield* SessionInput.promoteSteerInputs(ctx.db, ctx.events, notification.parentSessionID, 1)).map(
          (input) => input.id,
        ),
      ).toEqual([notification.id])
      expect(
        (yield* ctx.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, notification.id)).get())
          ?.session_id,
      ).toBe(notification.parentSessionID)
    }),
  )

  it.effect("persists cancellation of queued input and rebuilds the ledger from durable Session events", () =>
    Effect.gen(function* () {
      const ctx = yield* setup
      const input = { ...ctx.input, delivery: "queue" as const }
      const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, input)
      yield* prepare(ctx, reserved.task)
      const boundary = SessionMessage.ID.create()
      yield* ctx.events.publish(SessionEvent.Step.Started, {
        sessionID: reserved.task.childID,
        assistantMessageID: boundary,
        agent: "general",
        model,
        timestamp: DateTime.makeUnsafe(0),
      })
      yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...input, taskID: reserved.task.taskID })
      yield* SessionAgentTask.claim(ctx.db, ctx.events, {
        taskID: reserved.task.taskID,
        outcome: { status: "cancelled", reason: "stop-queued" },
      })
      yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: reserved.task.taskID })
      yield* ctx.events.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: reserved.task.childID,
        messageID: boundary,
        timestamp: DateTime.makeUnsafe(1),
      })
      expect((yield* SessionInput.find(ctx.db, reserved.receipt.inputID))?.cancelledSeq).toBeDefined()
      expect(yield* SessionInput.hasPending(ctx.db, reserved.task.childID, "queue")).toBe(false)
      expect(yield* SessionInput.nextPending(ctx.db, reserved.task.childID, "queue")).toBeUndefined()
      expect(yield* SessionInput.promoteNextQueuedInput(ctx.db, ctx.events, reserved.task.childID)).toBeUndefined()
      const records = yield* ctx.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, reserved.task.childID))
        .orderBy(asc(EventTable.seq))
        .all()
      const serialized = records.map((row) => ({
        id: row.id,
        aggregateID: row.aggregate_id,
        seq: row.seq,
        type: row.type,
        data: row.data,
      }))
      const saved = yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)
      yield* ctx.db.delete(SessionAgentTaskTable).where(eq(SessionAgentTaskTable.task_id, reserved.task.taskID)).run()
      yield* ctx.db.delete(SessionTable).where(eq(SessionTable.id, reserved.task.childID)).run()
      yield* ctx.events.remove(reserved.task.childID)
      yield* ctx.events.replay(serialized[0]!)
      yield* prepare(ctx, reserved.task)
      yield* ctx.events.replayAll(serialized.slice(1))
      expect(yield* SessionAgentTask.get(ctx.db, reserved.task.taskID)).toEqual(saved)
      expect((yield* SessionAgentTask.findSource(ctx.db, input.source))?.inputID).toBe(reserved.receipt.inputID)
      expect((yield* SessionInput.find(ctx.db, reserved.receipt.inputID))?.cancelledSeq).toBeDefined()
      expect(yield* SessionInput.promoteNextQueuedInput(ctx.db, ctx.events, reserved.task.childID)).toBeUndefined()
    }),
  )

  it.effect("upgrades existing input rows without loss and rebuilds the pending index", () =>
    Effect.gen(function* () {
      const ctx = yield* setup
      const inputID = SessionMessage.ID.create()
      yield* SessionInput.admit(ctx.db, ctx.events, {
        id: inputID,
        sessionID: ctx.input.source.parentSessionID,
        prompt: ctx.input.prompt,
        delivery: "queue",
      })
      yield* ctx.db.run("DROP TABLE session_agent_task_input")
      yield* ctx.db.run("DROP TABLE session_agent_task")
      yield* ctx.db.run("DROP INDEX session_input_agent_task_idx")
      yield* ctx.db.run("DROP INDEX session_input_session_pending_delivery_seq_idx")
      yield* ctx.db.run("ALTER TABLE session_input DROP COLUMN agent_task_id")
      yield* ctx.db.run("ALTER TABLE session_input DROP COLUMN cancelled_seq")
      yield* ctx.db.run(
        "CREATE INDEX session_input_session_pending_delivery_seq_idx ON session_input(session_id,promoted_seq,delivery,admitted_seq)",
      )
      yield* ctx.db.transaction((tx) => agentTaskMigration.up(tx))
      expect((yield* SessionInput.find(ctx.db, inputID))?.prompt.text).toBe("Inspect parser")
      expect(
        (yield* ctx.db.select().from(SessionInputTable).where(eq(SessionInputTable.id, inputID)).get())?.cancelled_seq,
      ).toBeNull()
      expect(
        (yield* ctx.db.all<{ name: string }>(
          sql`PRAGMA index_info('session_input_session_pending_delivery_seq_idx')`,
        )).map((row) => row.name),
      ).toEqual(["session_id", "promoted_seq", "cancelled_seq", "delivery", "admitted_seq"])
      expect((yield* SessionAgentTask.reserve(ctx.db, ctx.events, ctx.input)).task.state).toBe("preparing")
    }),
  )
})
