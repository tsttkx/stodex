import { Cause, Context, DateTime, Effect, Layer, Semaphore } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { MessageV2 } from "@/session/message-v2"
import { NotFoundError } from "@/storage/storage"
import { Hook } from "@opencode-ai/core/hook"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { SessionInput } from "@opencode-ai/core/session/input"
import { Prompt } from "@opencode-ai/core/session/prompt"

export interface Notification {
  readonly notification_id: string
  readonly message_id: string
  readonly session_id: string
  readonly status: "running" | "completed" | "blocked" | "failed" | "paused" | "cancelled" | "warning"
  readonly text: string
  readonly interaction?: WorkflowInteraction
  readonly recordOnly?: boolean
}

export interface WorkflowInteraction {
  readonly kind: "question" | "permission" | "blueprint"
  readonly event: "requested" | "answered" | "rejected" | "cancelled" | "published"
  readonly requestID: string
  readonly sourceSessionID: string
  readonly executionID?: string
  readonly text: string
}

export interface Interface {
  readonly notify: (notification: Notification) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorMainNotifier") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const current = yield* SessionStore.Service
    const events = yield* EventV2.Service
    const locations = yield* LocationServiceMap.Service
    const database = yield* Database.Service

    // Concurrent retries must share the lookup-and-publish boundary.
    const withProjection = Semaphore.makeUnsafe(1).withPermit
    const project = Effect.fn("CoordinatorMainNotifier.project")(function* (
      message: SessionV1.WithParts,
      taskNotification = true,
    ) {
      const id = SessionMessage.ID.make(message.info.id)
      if (yield* current.message(id)) return
      yield* events.publish(
        SessionEvent.Synthetic,
        {
          sessionID: message.info.sessionID,
          messageID: id,
          timestamp: DateTime.makeUnsafe(message.info.time.created),
          text: message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
          metadata: { modelVisible: true, taskNotification, displayRole: "user" },
        },
        { id: EventV2.ID.make(`evt_static_${id}`) },
      )
    }, withProjection)

    // Admission is durable; the process-global execution listener wakes Main asynchronously.
    // Never await a provider turn here: the Reactor must remain free to dispatch workers.
    const deliveries = KeyedMutex.makeUnsafe<string>()
    const deliver = Effect.fn("CoordinatorMainNotifier.deliver")(function* (notification: Notification) {
      const sessionID = SessionID.make(notification.session_id)
      const id = SessionMessage.ID.make(`msg_workflow_notification_${notification.message_id}`)
      if (yield* SessionInput.find(database.db, id)) return
      const session = yield* sessions.get(sessionID)
      // Preserve already delivered pre-inbox notifications without replaying history on upgrade.
      if (yield* current.message(SessionMessage.ID.make(notification.message_id))) return
      const recorded = yield* MessageV2.get({ sessionID, messageID: MessageID.make(notification.message_id) }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)),
        Effect.provideService(Database.Service, database),
      )
      if (recorded) return yield* project(recorded)
      const location = locations.get({
        directory: AbsolutePath.make(session.directory),
        workspaceID: session.workspaceID,
      })
      const notificationHook = Hook.Service.pipe(
        Effect.flatMap(
          (hooks) =>
            hooks.notification?.({
              sessionID,
              message: notification.text,
              title: "Workflow",
              notificationType: notification.status,
            }) ??
            Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
        ),
        Effect.provide(location),
      )
      // Notification hooks add context, never authorization. A stalled plugin
      // must not hold interaction records or durable admission for other hosts.
      const hook = yield* (notification.interaction ? notificationHook.pipe(
        Effect.timeout("2 seconds"),
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), () => Effect.succeed({
          executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [],
        })),
      ) : notificationHook)
      yield* SessionInput.admit(database.db, events, {
        id,
        sessionID,
        prompt: Prompt.make({
          text: [notification.text, ...hook.additionalContexts.map((context) => `<system-reminder>\n${context}\n</system-reminder>`)].join("\n"),
          system: [
            "This is a background Workflow event, not a request to resume work. Respond in the conversation's language.",
            notification.status === "completed" || notification.status === "failed"
              ? "Write a delivery report, not just a status acknowledgment: describe what was completed, the actual project deliverables and how to use them when provided, the supplied verification results, and remaining limitations or failures. Clearly identify missing verification details instead of inventing them."
              : "Briefly report this event, including the concrete question or blocker when user input is required.",
            "Report only supplied evidence; do not claim new verification. Do not poll, dispatch, retry, pause, or modify the workflow. After reporting, return to idle and let the background coordinator continue independently.",
            ...(notification.interaction ? ["This is an interaction snapshot from when the event occurred. The user may already have answered or dismissed it. Briefly report the supplied workflow progress and interaction record; never answer on the user's behalf, reissue a question or permission request, or ask for the same confirmation again."] : []),
          ].join("\n"),
        }),
        delivery: "queue",
        metadata: { origin: { kind: "task-notification" }, taskNotification: true, workflowNotification: true,
          ...(notification.interaction ? { workflowInteractionNotification: true } : {}) },
        provenance: { origin: { kind: "task-notification" }, taskNotification: true, workflowNotification: true,
          ...(notification.interaction ? { workflowInteractionNotification: true } : {}) },
      })
    })

    const notify = Effect.fn("CoordinatorMainNotifier.notify")(function* (notification: Notification) {
      if (notification.notification_id.endsWith(":planning:started")) return
      const interaction = notification.interaction
      if (interaction) yield* Effect.gen(function* () {
        const recordID = SessionMessage.ID.make(`msg_workflow_interaction_${notification.message_id}`)
        if (yield* current.message(recordID)) return
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: SessionID.make(notification.session_id),
          messageID: recordID,
          timestamp: DateTime.makeUnsafe(Date.now()),
          text: interaction.text,
          metadata: { modelVisible: false, displayRole: "assistant", workflowInteraction: interaction },
        }, { id: EventV2.ID.make(`evt_static_interaction_${recordID}`) })
      }).pipe(withProjection)
      if (notification.recordOnly) return
      // Serialize retries of this notification only. Hooks must never hold the
      // record publication lock or block a different notification's admission.
      yield* deliver(notification).pipe(deliveries.withLock(notification.message_id))
    })

    return Service.of({
      notify: (notification) =>
        notify(notification).pipe(
          Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
        ),
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Session.node, LocationServiceMap.node, SessionStore.node, EventV2.node, SessionProjector.node, Database.node],
})

export * as CoordinatorMainNotifier from "./coordinator-main-notifier"
