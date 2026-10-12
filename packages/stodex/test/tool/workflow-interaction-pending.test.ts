import { expect } from "bun:test"
import { Context, DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { Hook } from "@stodex-ai/core/hook"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionInput } from "@stodex-ai/core/session/input"
import { SessionInputTable } from "@stodex-ai/core/session/sql"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { Session } from "../../src/session/session"
import { CoordinatorMainNotifier } from "../../src/tool/coordinator-main-notifier"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      CoordinatorMainNotifier.node,
      Session.node,
      SessionStore.node,
      Database.node,
      EventV2.node,
      LocationServiceMap.node,
    ]),
    // The test owns promotion at the busy host's safe boundary. Building hook
    // locations must not also install an autonomous runner racing those reads.
    [[SessionExecution.node, Layer.mock(SessionExecution.Service, { wake: () => Effect.void })]],
  ),
)

function notification(
  sessionID: string,
  sourceSessionID: string,
  requestID: string,
  kind: "permission" | "question",
  event: "requested" | "answered" | "rejected" | "cancelled",
) {
  return {
    notification_id: `${sessionID}:${kind}:${requestID}:${event}`,
    message_id: `msg_pending_${sessionID}_${requestID}_${event}`,
    session_id: sessionID,
    status: "blocked" as const,
    text: `${kind} ${requestID} ${event}`,
    recordOnly: event !== "requested",
    interaction: { kind, event, requestID, sourceSessionID, text: `${kind} ${requestID} ${event}` },
  }
}

for (const kind of ["permission", "question"] as const) {
  for (const ending of ["answered", "rejected", "cancelled"] as const) {
    it.instance(
      `${kind} ${ending} cancels only its unpromoted reminder and keeps durable interaction history`,
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const notifier = yield* CoordinatorMainNotifier.Service
          const store = yield* SessionStore.Service
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const host = yield* sessions.create({ title: "Busy main" })
          const child = yield* sessions.create({ parentID: host.id, title: "Background" })
          const requested = notification(host.id, child.id, "resolved", kind, "requested")
          yield* notifier.notify(requested)
          yield* notifier.notify(notification(host.id, child.id, "still-active", kind, "requested"))
          yield* notifier.notify({
            notification_id: `ordinary-completion-${host.id}`,
            message_id: `msg_ordinary_completion_${host.id}`,
            session_id: host.id,
            status: "completed",
            text: "Ordinary task completed",
          })
          yield* notifier.notify(notification(host.id, child.id, "resolved", kind, ending))
          // Both requested outbox replay and result replay remain idempotent.
          yield* notifier.notify(requested)
          yield* notifier.notify(notification(host.id, child.id, "resolved", kind, ending))
          const inputs = yield* database.db
            .select()
            .from(SessionInputTable)
            .where(eq(SessionInputTable.session_id, host.id))
            .all()
            .pipe(Effect.orDie)
          expect(inputs).toHaveLength(3)
          expect(
            inputs.find((input) => input.id === `msg_workflow_notification_${requested.message_id}`)?.cancelled_seq,
          ).toBeNumber()
          expect(inputs.filter((input) => input.cancelled_seq === null)).toHaveLength(2)
          expect((yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id))?.prompt.text).toContain(
            "still-active",
          )
          const completion = yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)
          const after = yield* database.db
            .select({
              id: SessionInputTable.id,
              promoted: SessionInputTable.promoted_seq,
              cancelled: SessionInputTable.cancelled_seq,
            })
            .from(SessionInputTable)
            .where(eq(SessionInputTable.session_id, host.id))
            .all()
            .pipe(Effect.orDie)
          expect(completion?.prompt.text, JSON.stringify(after)).toBe("Ordinary task completed")
          expect(yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)).toBeUndefined()
          const history = yield* store.context(host.id)
          expect(history.filter((message) => message.type === "synthetic")).toHaveLength(3)
          expect(history.filter((message) => message.type === "user")).toHaveLength(2)
          expect(history.some((message) => message.type === "user" && message.text.includes("resolved"))).toBe(false)
        }),
      30_000,
    )
  }
}

it.instance(
  "an answered reminder already promoted into visible history is not removed or cancelled",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const notifier = yield* CoordinatorMainNotifier.Service
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const host = yield* sessions.create({ title: "Main" })
      const request = notification(host.id, host.id, "visible", "permission", "requested")
      yield* notifier.notify(request)
      const promoted = yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)
      yield* notifier.notify(notification(host.id, host.id, "visible", "permission", "answered"))
      expect(promoted).toBeDefined()
      expect((yield* store.context(host.id)).filter((message) => message.type === "user")).toMatchObject([
        { id: promoted!.id },
      ])
      expect((yield* SessionInput.find(database.db, promoted!.id))?.cancelledSeq).toBeUndefined()
    }),
  30_000,
)

it.instance(
  "durable answer preceding requested delivery survives notifier recreation without hiding active peers",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const notifier = yield* CoordinatorMainNotifier.Service
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const host = yield* sessions.create({ title: "Main" })
      const peer = yield* sessions.create({ title: "Other main" })
      yield* notifier.notify(notification(host.id, host.id, "late", "question", "answered"))
      const recreated = yield* CoordinatorMainNotifier.Service.pipe(
        Effect.provide(Layer.fresh(CoordinatorMainNotifier.layer)),
      )
      yield* recreated.notify(notification(host.id, host.id, "late", "question", "requested"))
      yield* recreated.notify(notification(peer.id, peer.id, "late", "question", "requested"))
      expect(
        yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, host.id))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(0)
      expect(
        yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, peer.id))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(1)
      expect((yield* store.context(host.id)).filter((message) => message.type === "synthetic")).toHaveLength(2)
    }),
  30_000,
)

it.instance(
  "requested retry repairs a durable terminal record whose cancellation did not finish",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const notifier = yield* CoordinatorMainNotifier.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const host = yield* sessions.create({ title: "Main" })
      const request = notification(host.id, host.id, "restart", "permission", "requested")
      yield* notifier.notify(request)
      const answered = notification(host.id, host.id, "restart", "permission", "answered")
      // Reproduce the durable state left by the previous notifier: terminal record
      // already projected, but its queued reminder has not been cancelled.
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID: host.id,
        messageID: SessionMessage.ID.make(`msg_workflow_interaction_${answered.message_id}`),
        timestamp: yield* DateTime.now,
        text: answered.text,
        metadata: { modelVisible: false, displayRole: "assistant", workflowInteraction: answered.interaction },
      })
      const recreated = yield* CoordinatorMainNotifier.Service.pipe(
        Effect.provide(Layer.fresh(CoordinatorMainNotifier.layer)),
      )
      yield* recreated.notify(request)
      const input = yield* SessionInput.find(
        database.db,
        SessionMessage.ID.make(`msg_workflow_notification_${request.message_id}`),
      )
      expect(input?.cancelledSeq).toBeNumber()
      expect(yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)).toBeUndefined()
    }),
  30_000,
)

it.instance(
  "a user queue input with a colliding reminder ID is never cancelled as an internal notification",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const notifier = yield* CoordinatorMainNotifier.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const store = yield* SessionStore.Service
      const host = yield* sessions.create({ title: "Main" })
      const request = notification(host.id, host.id, "collision", "permission", "requested")
      const id = SessionMessage.ID.make(`msg_workflow_notification_${request.message_id}`)
      yield* SessionInput.admit(database.db, events, {
        id,
        sessionID: host.id,
        prompt: Prompt.make({ text: "Actual user queued work must be preserved" }),
        delivery: "queue",
        interactive: true,
      })
      yield* notifier.notify(request)
      yield* notifier.notify(notification(host.id, host.id, "collision", "permission", "answered"))
      yield* notifier.notify(request)
      expect((yield* SessionInput.find(database.db, id))?.cancelledSeq).toBeUndefined()
      expect((yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id))?.id).toBe(id)
      expect((yield* store.context(host.id)).filter((message) => message.type === "user")).toMatchObject([
        { id, text: "Actual user queued work must be preserved" },
      ])
    }),
  30_000,
)

it.instance(
  "permission resolution finishes while its requested notification hook is still gated and prevents late admission",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const locations = yield* LocationServiceMap.Service
      const host = yield* sessions.create({ title: "Main" })
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const notifier = yield* CoordinatorMainNotifier.Service.pipe(
        Effect.provide(Layer.fresh(CoordinatorMainNotifier.layer)),
        Effect.provideService(LocationServiceMap.Service, {
          ...locations,
          get: (ref) =>
            Layer.unwrap(
              Layer.build(locations.get(ref)).pipe(
                Effect.map((context) =>
                  Layer.succeedContext(
                    Context.add(context, Hook.Service, {
                      ...Context.get(context, Hook.Service),
                      notification: () =>
                        Deferred.succeed(entered, undefined).pipe(
                          Effect.andThen(Deferred.await(release)),
                          Effect.as({
                            executions: [],
                            blockingErrors: [],
                            preventContinuation: false,
                            additionalContexts: [],
                          }),
                        ),
                    }),
                  ),
                ),
              ),
            ),
        }),
      )
      const request = notification(host.id, host.id, "gated", "permission", "requested")
      const pending = yield* notifier.notify(request).pipe(Effect.forkScoped)
      yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
      yield* notifier
        .notify(notification(host.id, host.id, "gated", "permission", "answered"))
        .pipe(Effect.timeout("1 second"))
      expect((yield* store.context(host.id)).filter((message) => message.type === "synthetic")).toHaveLength(2)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(pending)
      yield* notifier.notify(request)
      expect(
        yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, host.id))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(0)
    }),
  30_000,
)
