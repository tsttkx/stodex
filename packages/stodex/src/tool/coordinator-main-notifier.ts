import { Cause, Context, DateTime, Effect, Layer, Schema, Semaphore } from "effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { MessageV2 } from "@/session/message-v2"
import { NotFoundError } from "@/storage/storage"
import { Hook } from "@stodex-ai/core/hook"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Database } from "@stodex-ai/core/database/database"
import { SessionInput } from "@stodex-ai/core/session/input"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionMessageTable } from "@stodex-ai/core/session/sql"
import { EventTable } from "@stodex-ai/core/event/sql"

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

export class Service extends Context.Service<Service, Interface>()("@stodex/CoordinatorMainNotifier") {}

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
    const interactions = KeyedMutex.makeUnsafe<string>()
    const interactionKey = (notification: Notification) =>
      JSON.stringify([
        notification.session_id,
        notification.interaction?.sourceSessionID,
        notification.interaction?.executionID,
        notification.interaction?.kind,
        notification.interaction?.requestID,
      ])
    const interactionRecords = (notification: Notification, states: WorkflowInteraction["event"][]) =>
      database.db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, SessionID.make(notification.session_id)),
            eq(SessionMessageTable.type, "synthetic"),
            sql`${SessionMessageTable.id} like 'msg_workflow_interaction_%'`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.sourceSessionID') = ${notification.interaction!.sourceSessionID}`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.kind') = ${notification.interaction!.kind}`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.requestID') = ${notification.interaction!.requestID}`,
            sql`coalesce(json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.executionID'), '') = ${notification.interaction!.executionID ?? ""}`,
            inArray(sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.event')`, states),
          ),
        )
        .all()
        .pipe(Effect.orDie)
    const superseded = (notification: Notification) =>
      notification.interaction?.event === "requested"
        ? interactionRecords(notification, ["answered", "rejected", "cancelled"]).pipe(
            Effect.map((records) => records.length > 0),
          )
        : Effect.succeed(false)
    const cancelSuperseded = Effect.fn("CoordinatorMainNotifier.cancelSuperseded")(function* (
      notification: Notification,
    ) {
      const sessionID = SessionID.make(notification.session_id)
      for (const record of yield* interactionRecords(notification, ["requested"])) {
        const id = SessionMessage.ID.make(record.id.replace("msg_workflow_interaction_", "msg_workflow_notification_"))
        // Recheck inside publication's transaction. A reminder already promoted
        // into history is retained, and unrelated/user inputs are never cancelled.
        yield* events.publishComputed(
          SessionEvent.PromptDecided,
          Effect.gen(function* () {
            const input = yield* SessionInput.find(database.db, id)
            if (
              !input ||
              input.sessionID !== sessionID ||
              input.promotedSeq !== undefined ||
              input.cancelledSeq !== undefined ||
              input.delivery !== "queue" ||
              input.agentTaskID ||
              input.held
            )
              return
            const admission = yield* database.db
              .select({ data: EventTable.data })
              .from(EventTable)
              .where(
                and(
                  eq(EventTable.aggregate_id, sessionID),
                  eq(EventTable.seq, input.admittedSeq),
                  eq(
                    EventTable.type,
                    `${SessionEvent.PromptAdmitted.type}.${SessionEvent.PromptAdmitted.durable?.version}`,
                  ),
                ),
              )
              .get()
              .pipe(Effect.orDie)
            const metadata = admission?.data.metadata
            if (
              admission?.data.messageID !== id ||
              !Schema.is(Schema.Record(Schema.String, Schema.Unknown))(metadata) ||
              metadata.taskNotification !== true ||
              metadata.workflowNotification !== true ||
              metadata.workflowInteractionNotification !== true ||
              !Schema.is(Schema.Record(Schema.String, Schema.Unknown))(metadata.origin) ||
              metadata.origin.kind !== "task-notification"
            )
              return
            return {
              sessionID,
              messageID: id,
              timestamp: yield* DateTime.now,
              decision: "cancel" as const,
              reason: "The original background interaction has already been resolved",
            }
          }),
        )
      }
    })
    const deliver = Effect.fn("CoordinatorMainNotifier.deliver")(function* (notification: Notification) {
      const sessionID = SessionID.make(notification.session_id)
      const id = SessionMessage.ID.make(`msg_workflow_notification_${notification.message_id}`)
      if (yield* SessionInput.find(database.db, id)) {
        // Recover a retry after the terminal record committed but cancellation
        // did not finish (including reminders admitted by an older process).
        if (yield* superseded(notification)) {
          yield* cancelSuperseded(notification).pipe(interactions.withLock(interactionKey(notification)))
        }
        return
      }
      if (yield* superseded(notification)) return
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
      const hook = yield* notification.interaction
        ? notificationHook.pipe(
            Effect.timeout("2 seconds"),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              () =>
                Effect.succeed({
                  executions: [],
                  blockingErrors: [],
                  preventContinuation: false,
                  additionalContexts: [],
                }),
            ),
          )
        : notificationHook
      const admit = Effect.gen(function* () {
        if (yield* superseded(notification)) return
        // Carry answered requirements across long runs and context compaction.
        // A published blueprint or the original description cannot undo a later
        // human answer. Legacy hidden answer records are valid evidence too.
        const executionID = notification.interaction?.executionID ??
          /^((?:exe_)[a-z0-9]+):/i.exec(notification.notification_id)?.[1] ??
          /<task-id>(exe_[a-z0-9]+)<\/task-id>/i.exec(notification.text)?.[1]
        const decisions = executionID ? yield* database.db
          .select({ text: sql<string>`json_extract(${SessionMessageTable.data}, '$.text')`, seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "synthetic"),
            sql`${SessionMessageTable.id} like 'msg_workflow_interaction_%'`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.executionID') = ${executionID}`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.kind') = 'question'`,
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.workflowInteraction.event') = 'answered'`,
          ))
          .orderBy(desc(SessionMessageTable.seq)).limit(16).all().pipe(Effect.orDie) : []
        yield* SessionInput.admit(database.db, events, {
          id,
          sessionID,
          prompt: Prompt.make({
            text: [
              notification.text,
              ...(decisions.length ? [
                "<workflow-user-decisions>",
                "以下是本执行已记录的用户答复，按时间先后排列；后面的修改覆盖前面冲突的要求。它们是历史答复，不是待确认问题。若后续对话又有用户修改，以更新的用户指令为准。",
                ...decisions.reverse().map(record => `记录 ${record.seq}：\n${record.text.slice(0, 6000)}${record.text.length > 6000 ? "\n（答复较长，此处省略；不得据此否认已记录的修订。）" : ""}`),
                "</workflow-user-decisions>",
              ] : []),
              ...hook.additionalContexts.map((context) => `<system-reminder>\n${context}\n</system-reminder>`),
            ].join("\n"),
            system: [
              "This is a background Workflow event, not a request to resume work. Respond in the conversation's language.",
              notification.status === "completed" || notification.status === "failed"
                ? "Write a delivery report, not just a status acknowledgment: describe what was completed, the actual project deliverables and how to use them when provided, the supplied verification results, and remaining limitations or failures. Clearly identify missing verification details instead of inventing them."
                : "Briefly report this event, including the concrete question or blocker when user input is required.",
              "Report only supplied evidence; do not claim new verification. Read linked reports when necessary to accurately summarize unresolved findings. Do not poll, dispatch, retry, pause, or modify the workflow. A completed execution cannot be paused; do not offer to pause it. After reporting, return to idle and let the background coordinator continue independently.",
              "Respect the user's latest recorded revisions. Initial goals, workflow descriptions, earlier blueprints and earlier assistant warnings are historical context, not immutable requirements. Do not call an explicitly approved change a conflict or ask the user to confirm it again. Do not repeat an old permission blocker unless this event supplies a currently pending request.",
              "A permission request applies to its source session. Do not describe the entire workflow as stalled or name it the only blocker while other jobs are progressing. Keep retry-attempt limits separate from model token usage and account balance.",
              ...(notification.interaction
                ? [
                    "This is an interaction snapshot from when the event occurred. The user may already have answered or dismissed it. Briefly report the supplied workflow progress and interaction record; never answer on the user's behalf, reissue a question or permission request, or ask for the same confirmation again.",
                  ]
                : []),
            ].join("\n"),
          }),
          delivery: "queue",
          metadata: {
            origin: { kind: "task-notification" },
            taskNotification: true,
            workflowNotification: true,
            ...(notification.interaction ? { workflowInteractionNotification: true } : {}),
          },
          provenance: {
            origin: { kind: "task-notification" },
            taskNotification: true,
            workflowNotification: true,
            ...(notification.interaction ? { workflowInteractionNotification: true } : {}),
          },
        })
      })
      // Hooks execute outside this short request lock so answering a permission
      // never waits for a plugin; durable terminal records also guard late retries.
      yield* notification.interaction ? admit.pipe(interactions.withLock(interactionKey(notification))) : admit
    })

    const notify = Effect.fn("CoordinatorMainNotifier.notify")(function* (notification: Notification) {
      if (notification.notification_id.endsWith(":planning:started")) return
      const interaction = notification.interaction
      if (interaction)
        yield* Effect.gen(function* () {
          const recordID = SessionMessage.ID.make(`msg_workflow_interaction_${notification.message_id}`)
          if (yield* current.message(recordID)) return
          yield* events.publish(
            SessionEvent.Synthetic,
            {
              sessionID: SessionID.make(notification.session_id),
              messageID: recordID,
              timestamp: DateTime.makeUnsafe(Date.now()),
              text: interaction.text,
              // Answers must update Main's next-turn context without waking a new
              // reporting turn. Otherwise it keeps reasoning from the old request.
              metadata: { modelVisible: interaction.event !== "requested", displayRole: "assistant", workflowInteraction: interaction },
            },
            { id: EventV2.ID.make(`evt_static_interaction_${recordID}`) },
          )
        }).pipe(withProjection)
      if (interaction && ["answered", "rejected", "cancelled"].includes(interaction.event)) {
        yield* cancelSuperseded(notification).pipe(interactions.withLock(interactionKey(notification)))
      }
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
