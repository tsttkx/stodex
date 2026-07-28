import { describe, expect } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Layer } from "effect"
import { CoordinatorMainNotifier } from "../../src/tool/coordinator-main-notifier"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

describe("coordinator Main notifier", () => {
  let promptInput: SessionPrompt.PromptInput | undefined
  let prompted = 0
  let loops = 0
  let stored: SessionV1.WithParts[] = []
  const sessionID = SessionID.make("ses_main")
  const messageID = MessageID.make("msg_notification")
  const message: SessionV1.WithParts = {
    info: {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "main",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
    },
    parts: [],
  }
  const layer = CoordinatorMainNotifier.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Session.Service, {
          get: () => Effect.succeed({ id: sessionID, agent: "main" } as Session.Info),
          messages: () => Effect.succeed(stored),
        }),
        Layer.mock(SessionPrompt.Service, {
          prompt: (input) => {
            promptInput = input
            prompted++
            return input.noReply ? Effect.succeed(message) : Effect.never
          },
          loop: () =>
            Effect.sync(() => {
              loops++
            }).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    ),
  )
  const it = testEffect(layer)

  // 通知只持久投递，绝不启动 Main 的 LLM 回合——否则后台调度会占用交互会话，用户输入被 QUEUED。
  it.effect("persists the notification without starting a Main turn", () =>
    Effect.gen(function* () {
      stored = []
      prompted = 0
      loops = 0
      const notifier = yield* CoordinatorMainNotifier.Service
      yield* notifier.notify({
        notification_id: "notification-1",
        message_id: messageID,
        session_id: sessionID,
        status: "blocked",
        text: "blocked",
      })

      expect(promptInput?.noReply).toBe(true)
      expect(prompted).toBe(1)
      expect(loops).toBe(0)
    }),
  )

  it.effect("stays idempotent when the notification is already stored", () =>
    Effect.gen(function* () {
      stored = [message]
      prompted = 0
      loops = 0
      const notifier = yield* CoordinatorMainNotifier.Service
      yield* notifier.notify({
        notification_id: "notification-1",
        message_id: messageID,
        session_id: sessionID,
        status: "blocked",
        text: "blocked",
      })

      expect(prompted).toBe(0)
      expect(loops).toBe(0)
    }),
  )
})
