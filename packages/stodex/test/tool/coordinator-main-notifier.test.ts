import { describe, expect } from "bun:test"
import { ModelV2 } from "@stodex-ai/core/model"
import { Model } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols/openai-chat"
import { toLLMMessages } from "@stodex-ai/core/session/runner/to-llm-message"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Database } from "@stodex-ai/core/database/database"
import { SessionInputTable } from "@stodex-ai/core/session/sql"
import { SessionInput } from "@stodex-ai/core/session/input"
import { EventV2 } from "@stodex-ai/core/event"
import { Hook } from "@stodex-ai/core/hook"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { eq } from "drizzle-orm"
import { CoordinatorMainNotifier } from "../../src/tool/coordinator-main-notifier"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageV2 } from "../../src/session/message-v2"
import { renderTaskNotification } from "../../src/session/task-notification"
import { MessageID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

describe("coordinator Main notifier integration", () => {
  const it = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        CoordinatorMainNotifier.node,
        Session.node,
        SessionPrompt.node,
        MessageV2.node,
        SessionStore.node,
        Database.node,
        EventV2.node,
        LocationServiceMap.node,
      ]),
    ),
  )

  it.instance("completion carries approved requirement revisions only from its own execution", () => Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const notifier = yield* CoordinatorMainNotifier.Service
    const session = yield* sessions.create({ title: "Amended requirements" })
    for (const [executionID, text] of [["exe_amended", "用户已答复：将 5 题全黄改为 2 黄 + 3 绿"], ["exe_other", "OTHER_EXECUTION_SECRET"]]) {
      yield* notifier.notify({
        notification_id: `${executionID}:answer`, message_id: `msg_${executionID}_answer`,
        session_id: session.id, status: "running", text, recordOnly: true,
        interaction: { kind: "question", event: "answered", requestID: "difficulty",
          sourceSessionID: session.id, executionID, text },
      })
    }
    yield* notifier.notify({
      notification_id: "exe_amended:completed", message_id: "msg_amended_done",
      session_id: session.id, status: "completed", text: "Execution completed. Original description: 5 题全黄",
    })
    const rows = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.prompt.text).toContain("将 5 题全黄改为 2 黄 + 3 绿")
    expect(rows[0]!.prompt.text).not.toContain("OTHER_EXECUTION_SECRET")
    expect(rows[0]!.prompt.system).toContain("not immutable requirements")
    expect(rows[0]!.prompt.system).toContain("currently pending request")
  }))

  for (const event of ["answered", "rejected", "cancelled"] as const) {
    it.instance(`a ${event} interaction suppresses late requests regardless of model visibility`, () => Effect.gen(function* () {
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const notifier = yield* CoordinatorMainNotifier.Service
      const session = yield* sessions.create({ title: "Resolved workflow interaction" })
      const interaction = { kind: "permission" as const, requestID: "directory", sourceSessionID: session.id, executionID: "exe_one" }
      yield* notifier.notify({
        notification_id: `resolved-${event}`, message_id: `msg_resolved_${event}`,
        session_id: session.id, status: "running", text: "Resolved", recordOnly: true,
        interaction: { ...interaction, event, text: "Already resolved" },
      })
      const late = {
        notification_id: `late-${event}`, message_id: `msg_late_${event}`,
        session_id: session.id, status: "blocked" as const, text: "Outdated request",
        interaction: { ...interaction, event: "requested" as const, text: "Allow?" },
      }
      yield* Effect.all([notifier.notify(late), notifier.notify(late)], { concurrency: "unbounded" })
      expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(0)
      yield* notifier.notify({ ...late, notification_id: `other-${event}`, message_id: `msg_other_${event}`,
        interaction: { ...late.interaction, executionID: "exe_two" } })
      expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(1)
    }))
  }

  for (const status of ["running", "completed", "failed", "blocked", "paused", "cancelled", "warning"] as const)
    for (const legacyFirst of [false, true])
      it.instance(
        `${legacyFirst ? "preserves legacy" : "durably queues"} ${status} exactly once without awaiting a Main turn`,
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const current = yield* SessionStore.Service
            const database = yield* Database.Service
            const notifier = yield* CoordinatorMainNotifier.Service
            const prompts = yield* SessionPrompt.Service
            const events = yield* EventV2.Service
            const session = yield* sessions.create({
              title: "Main",
              agent: "general",
              model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("model") },
            })
            const messageID = MessageID.make(`msg_workflow_${status}`)
            const text = renderTaskNotification({
              taskID: "exe_notification",
              taskType: "local_workflow",
              status,
              summary: `Workflow code-review reported ${status}`,
            })
            const notification = {
              notification_id: `notification-${status}`,
              message_id: messageID,
              session_id: session.id,
              status,
              text,
            }

            if (legacyFirst) {
              yield* prompts.prompt({
                sessionID: session.id,
                messageID,
                agent: "general",
                noReply: true,
                parts: [{ type: "text", synthetic: true, text }],
              })
              expect(yield* current.context(session.id)).toMatchObject([{ id: messageID, type: "user", text }])
              expect(yield* current.message(SessionMessage.ID.make(messageID))).toBeUndefined()
            }
            yield* Effect.all([notifier.notify(notification), notifier.notify(notification)], {
              concurrency: "unbounded",
            })
            yield* notifier.notify(notification)
            const inputs = yield* database.db
              .select()
              .from(SessionInputTable)
              .where(eq(SessionInputTable.session_id, session.id))
              .all()
              .pipe(Effect.orDie)
            expect(inputs).toHaveLength(legacyFirst ? 0 : 1)
            const projectedID = legacyFirst ? messageID : `msg_workflow_notification_${messageID}`
            if (!legacyFirst) {
              expect(inputs[0]).toMatchObject({ id: projectedID, delivery: "queue", promoted_seq: null })
              expect(inputs[0]?.prompt.system).toContain(status === "completed" || status === "failed"
                ? "Write a delivery report, not just a status acknowledgment"
                : "Briefly report this event")
              expect(yield* current.message(SessionMessage.ID.make(projectedID))).toBeUndefined()
              yield* SessionInput.promoteNextQueuedInput(database.db, events, session.id)
              expect(yield* SessionInput.promoteNextQueuedInput(database.db, events, session.id)).toBeUndefined()
            }
            const legacy = yield* sessions.messages({ sessionID: session.id })
            expect(legacy).toHaveLength(legacyFirst ? 1 : 0)
            if (legacyFirst) expect(legacy[0]?.info).toMatchObject({ id: projectedID, role: "user" })
            const messages = yield* current.context(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatchObject({
              id: projectedID,
              type: legacyFirst ? "synthetic" : "user",
              text,
              metadata: legacyFirst
                ? { modelVisible: true, taskNotification: true, displayRole: "user" }
                : { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
            })
            const context = toLLMMessages(
              messages,
              Model.make({ id: "model", provider: "test", route: OpenAIChat.route }),
            )
            expect(context).toHaveLength(1)
            expect(context[0]).toMatchObject({ role: "user", content: [{ type: "text", text: expect.stringContaining(text) }] })
            expect(yield* current.message(SessionMessage.ID.make(projectedID))).toMatchObject({ message: { text } })
            yield* notifier.notify(notification)
            expect(yield* current.context(session.id)).toHaveLength(1)
          }),
        30_000,
      )

  it.instance("startup progress stays in the panel without admitting a response", () => Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const notifier = yield* CoordinatorMainNotifier.Service
    const session = yield* sessions.create({ title: "Main", agent: "general" })
    yield* notifier.notify({
      notification_id: "exe_panel:planning:started",
      message_id: "msg_startup",
      session_id: session.id,
      status: "running",
      text: "Workflow started in the background",
    })
    expect(yield* sessions.messages({ sessionID: session.id })).toHaveLength(0)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, session.id)).all().pipe(Effect.orDie)).toHaveLength(0)
  }))

  for (const failure of ["hanging", "defect", "interrupted"] as const) {
    it.instance(`interaction notification ${failure} hook cannot strand records or other hosts`, () => Effect.gen(function* () {
      const sessions = yield* Session.Service
      const current = yield* SessionStore.Service
      const database = yield* Database.Service
      const locations = yield* LocationServiceMap.Service
      const host = yield* sessions.create({ title: "Question host", agent: "general" })
      const other = yield* sessions.create({ title: "Other host", agent: "general" })
      const entered = yield* Deferred.make<void>()
      const notifier = yield* CoordinatorMainNotifier.Service.pipe(
        Effect.provide(Layer.fresh(CoordinatorMainNotifier.layer)),
        Effect.provideService(LocationServiceMap.Service, {
          ...locations,
          get: (ref) => Layer.unwrap(Layer.build(locations.get(ref)).pipe(Effect.map((context) => Layer.succeedContext(Context.add(context, Hook.Service, {
            ...Context.get(context, Hook.Service),
            notification: (input) => input.sessionID !== host.id
              ? Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: ["OTHER_HOST_CONTEXT"] })
              : Deferred.succeed(entered, undefined).pipe(Effect.andThen(failure === "defect"
                ? Effect.die(new Error("Broken Notification hook")) : Effect.never)),
          }))))),
        }),
      )
      const requested = {
        notification_id: `question:${failure}:requested`, message_id: `msg_question_${failure}_requested`,
        session_id: host.id, status: "blocked" as const, text: "Background question requested; event-time progress only",
        interaction: { kind: "question" as const, event: "requested" as const, requestID: `request-${failure}`,
          sourceSessionID: host.id, text: "Approve the existing plan?" },
      }
      const run = yield* notifier.notify(requested).pipe(Effect.forkScoped)
      yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
      if (failure === "interrupted") {
        yield* Fiber.interrupt(run)
        const interrupted = yield* Fiber.await(run)
        expect(Exit.isFailure(interrupted)).toBe(true)
        if (Exit.isFailure(interrupted)) expect(Cause.hasInterrupts(interrupted.cause)).toBe(true)
      }
      const answered = yield* notifier.notify({ ...requested, notification_id: `question:${failure}:answered`,
        message_id: `msg_question_${failure}_answered`, recordOnly: true,
        interaction: { ...requested.interaction, event: "answered", text: "User answered: Yes" },
      }).pipe(Effect.forkScoped)
      const peer = yield* notifier.notify({ ...requested, notification_id: `question:${failure}:other`,
        message_id: `msg_question_${failure}_other`, session_id: other.id,
        interaction: { ...requested.interaction, sourceSessionID: other.id, requestID: `other-${failure}` },
      }).pipe(Effect.forkScoped)
      if (failure !== "interrupted") yield* Fiber.join(run).pipe(Effect.timeout("5 seconds"))
      yield* Fiber.join(answered).pipe(Effect.timeout("5 seconds"))
      yield* Fiber.join(peer).pipe(Effect.timeout("5 seconds"))
      const records = (yield* current.context(host.id)).filter((message) => message.type === "synthetic")
      expect(records.map((record) => record.text)).toEqual(["Approve the existing plan?", "User answered: Yes"])
      const inputs = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)
      // An immediate hook failure can admit before the answer arrives; a gated
      // hook must observe the durable answer before admitting. Neither may remain pending.
      expect(inputs.length).toBeLessThanOrEqual(failure === "interrupted" ? 0 : 1)
      expect(inputs.every((input) => input.cancelled_seq !== null)).toBe(true)
      const peerInputs = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, other.id)).all().pipe(Effect.orDie)
      expect(peerInputs).toHaveLength(1)
      expect(peerInputs[0]?.prompt.text).toContain("OTHER_HOST_CONTEXT")
      if (failure === "defect") {
        const ordinary = yield* notifier.notify({ notification_id: "ordinary-hook-defect", message_id: "msg_ordinary_hook_defect",
          session_id: host.id, status: "running", text: "Ordinary notification" }).pipe(Effect.exit)
        expect(Exit.isFailure(ordinary)).toBe(true)
        expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)).toHaveLength(inputs.length)
      }
    }), 30_000)
  }

  it.instance("a slow ordinary hook cannot block interaction records or admission in either host", () => Effect.gen(function* () {
    const sessions = yield* Session.Service
    const current = yield* SessionStore.Service
    const database = yield* Database.Service
    const locations = yield* LocationServiceMap.Service
    const host = yield* sessions.create({ title: "Slow notification host" })
    const other = yield* sessions.create({ title: "Other host" })
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const calls = { slow: 0 }
    const notifier = yield* CoordinatorMainNotifier.Service.pipe(
      Effect.provide(Layer.fresh(CoordinatorMainNotifier.layer)),
      Effect.provideService(LocationServiceMap.Service, {
        ...locations,
        get: (ref) => Layer.unwrap(Layer.build(locations.get(ref)).pipe(Effect.map((context) =>
          Layer.succeedContext(Context.add(context, Hook.Service, {
            ...Context.get(context, Hook.Service),
            notification: (input) => Effect.gen(function* () {
              if (input.message === "Slow notification") {
                calls.slow++
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
              }
              return { executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }
            }),
          }))))),
      }),
    )
    const ordinary = { notification_id: "slow", message_id: "msg_slow", session_id: host.id,
      status: "completed" as const, text: "Slow notification" }
    const run = yield* Effect.all([notifier.notify(ordinary), notifier.notify(ordinary)], { concurrency: "unbounded" }).pipe(Effect.forkScoped)
    yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
    const requested = { notification_id: "requested", message_id: "msg_requested", session_id: host.id,
      status: "blocked" as const, text: "Question requested",
      interaction: { kind: "question" as const, event: "requested" as const, requestID: "request",
        sourceSessionID: host.id, text: "Approve this plan?" } }
    yield* Effect.all([notifier.notify(requested), notifier.notify(requested), notifier.notify(requested)], { concurrency: "unbounded" })
      .pipe(Effect.timeout("5 seconds"))
    const answered = { ...requested, notification_id: "answered", message_id: "msg_answered", recordOnly: true,
      interaction: { ...requested.interaction, event: "answered" as const, text: "User answered: Yes" } }
    yield* Effect.all([notifier.notify(answered), notifier.notify(answered), notifier.notify({ ...requested,
      notification_id: "peer", message_id: "msg_peer", session_id: other.id,
      interaction: { ...requested.interaction, sourceSessionID: other.id },
    })], { concurrency: "unbounded" }).pipe(Effect.timeout("5 seconds"))
    expect((yield* current.context(host.id)).map((message) => message.type === "synthetic" ? message.text : "")).toEqual([
      "Approve this plan?", "User answered: Yes",
    ])
    expect(yield* current.context(other.id)).toHaveLength(1)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)).toHaveLength(1)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, other.id)).all().pipe(Effect.orDie)).toHaveLength(1)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(run).pipe(Effect.timeout("5 seconds"))
    expect(calls.slow).toBe(1)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)).toHaveLength(2)
  }), 30_000)
})
