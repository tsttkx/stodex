import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, SessionID } from "@/session/schema"

export interface Notification {
  readonly notification_id: string
  readonly message_id: string
  readonly session_id: string
  readonly status: "completed" | "blocked" | "failed" | "paused" | "cancelled"
  readonly text: string
}

export interface Interface {
  readonly notify: (notification: Notification) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorMainNotifier") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const prompts = yield* SessionPrompt.Service

    const notify = Effect.fn("CoordinatorMainNotifier.notify")(function* (notification: Notification) {
      const sessionID = SessionID.make(notification.session_id)
      const session = yield* sessions.get(sessionID)
      const messages = yield* sessions.messages({ sessionID })
      const existing = messages.some((message) => message.info.id === notification.message_id)
      const answered = messages.some(
        (message) =>
          message.info.role === "assistant" &&
          message.info.parentID === notification.message_id &&
          message.info.finish !== undefined,
      )
      if (answered) return
      if (existing) {
        yield* prompts.loop({ sessionID })
        return
      }
      yield* prompts.prompt({
        sessionID,
        messageID: MessageID.make(notification.message_id),
        agent: session.agent ?? "main",
        parts: [{ type: "text", synthetic: true, text: notification.text }],
      })
    })

    return Service.of({
      notify: (notification) =>
        notify(notification).pipe(
          Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
        ),
    })
  }),
)

export const node = LayerNode.make({ service: Service, layer, deps: [Session.node, SessionPrompt.node] })

export * as CoordinatorMainNotifier from "./coordinator-main-notifier"
