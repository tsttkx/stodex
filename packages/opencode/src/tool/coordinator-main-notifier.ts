import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, SessionID } from "@/session/schema"
import { Hook } from "@opencode-ai/core/hook"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { AbsolutePath } from "@opencode-ai/core/schema"

export interface Notification {
  readonly notification_id: string
  readonly message_id: string
  readonly session_id: string
  readonly status: "running" | "completed" | "blocked" | "failed" | "paused" | "cancelled" | "warning"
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
    const prompts = yield* SessionPrompt.Service
    const locations = yield* LocationServiceMap.Service.pipe(Effect.provide(locationServiceMapLayer))

    // 通知只做**持久投递**：把合成消息写进 Main 会话就结束，绝不触发 Main 的 LLM 回合。
    // 曾经在这里同步 prompt（阻塞 Reactor 的 dispatch 循环 103 秒，实盘：worker 凭据签发后无人领取），
    // 改成 fork loop 后 Reactor 不再阻塞，但 Main 会话仍被后台唤醒占用——用户输入排队 QUEUED，
    // 且没有任何界面提示为什么不能输入。调度进度不该由交互会话承载：
    // 消息已经落库，用户下一次输入时 Main 自然看到它。
    const notify = Effect.fn("CoordinatorMainNotifier.notify")(function* (notification: Notification) {
      const sessionID = SessionID.make(notification.session_id)
      const session = yield* sessions.get(sessionID)
      const messages = yield* sessions.messages({ sessionID })
      // 幂等：同一 message_id 已投递过就不重复执行通知 Hook 或落库。
      if (messages.some((message) => message.info.id === notification.message_id)) return
      const location = locations.get({
        directory: AbsolutePath.make(session.directory),
        workspaceID: session.workspaceID,
      })
      const hook = yield* Hook.Service.pipe(
        Effect.flatMap((hooks) =>
          hooks.notification?.({
            sessionID,
            message: notification.text,
            title: "Workflow",
            notificationType: notification.status,
          }) ?? Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
        ),
        Effect.provide(location),
      )
      for (const context of hook.additionalContexts)
        yield* prompts.prompt({
          sessionID,
          agent: session.agent ?? "general",
          noReply: true,
          parts: [{ type: "text", synthetic: true, text: `<system-reminder>\n${context}\n</system-reminder>` }],
        })
      yield* prompts.prompt({
        sessionID,
        messageID: MessageID.make(notification.message_id),
        agent: session.agent ?? "general",
        noReply: true,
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

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Session.node, SessionPrompt.node, LocationServiceMap.node],
})

export * as CoordinatorMainNotifier from "./coordinator-main-notifier"
