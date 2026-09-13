import { describe, expect } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { Model } from "@opencode-ai/llm"
import { OpenAIChat } from "@opencode-ai/llm/protocols/openai-chat"
import { toLLMMessages } from "@opencode-ai/core/session/runner/to-llm-message"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { Database } from "@opencode-ai/core/database/database"
import { SessionInputTable } from "@opencode-ai/core/session/sql"
import { Effect } from "effect"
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
      ]),
    ),
  )

  for (const status of ["completed", "failed", "blocked", "paused", "cancelled"] as const)
    for (const legacyFirst of [false, true])
      it.instance(
        `${legacyFirst ? "backfills legacy" : "persists"} ${status} without admitting or starting a Main turn`,
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const current = yield* SessionStore.Service
            const database = yield* Database.Service
            const notifier = yield* CoordinatorMainNotifier.Service
            const prompts = yield* SessionPrompt.Service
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
            const legacy = yield* sessions.messages({ sessionID: session.id })
            expect(legacy).toHaveLength(1)
            expect(legacy[0]?.info).toMatchObject({ id: messageID, role: "user" })
            const messages = yield* current.context(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatchObject({
              id: messageID,
              type: "synthetic",
              text,
              metadata: { modelVisible: true, taskNotification: true, displayRole: "user" },
            })
            const context = toLLMMessages(
              messages,
              Model.make({ id: "model", provider: "test", route: OpenAIChat.route }),
            )
            expect(context).toHaveLength(1)
            expect(context[0]).toMatchObject({ role: "user", content: [{ type: "text", text }] })
            expect(yield* current.message(SessionMessage.ID.make(messageID))).toMatchObject({ message: { text } })
            const inputs = yield* database.db
              .select()
              .from(SessionInputTable)
              .where(eq(SessionInputTable.session_id, session.id))
              .all()
              .pipe(Effect.orDie)
            expect(inputs).toHaveLength(0)
          }),
        30_000,
      )
})
