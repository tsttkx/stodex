import { expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Cause, Effect, Exit, Fiber, Schema } from "effect"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Provider } from "../../src/provider/provider"
import { Question } from "../../src/question"
import { Session } from "../../src/session/session"
import { MessageID } from "../../src/session/schema"
import { PlanExitTool } from "../../src/tool/plan"
import { Truncate } from "../../src/tool/truncate"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Question.node,
      EventV2Bridge.node,
      Truncate.node,
      Agent.node,
      Session.node,
      Provider.node,
      SessionProjector.node,
      CrossSpawnSpawner.node,
    ]),
  ),
)

for (const answers of [[], [[]], [["No"]], [["later"]], [["Yes", "No"]], [["Yes"]]]) {
  it.instance(`requires explicit plan approval: ${JSON.stringify(answers)}`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const question = yield* Question.Service
      const session = yield* sessions.create({})
      const message = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "plan",
        model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
      })
      const info = yield* PlanExitTool
      const tool = yield* info.init()
      const fiber = yield* tool
        .execute(
          {},
          {
            sessionID: session.id,
            messageID: message.id,
            agent: "plan",
            abort: AbortSignal.any([]),
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkScoped)
      const request = yield* pollWithTimeout(
        Effect.gen(function* () {
          const completed = fiber.pollUnsafe()
          if (completed && Exit.isFailure(completed)) return yield* Effect.failCause(completed.cause)
          return (yield* question.list())[0]
        }),
        "Plan approval was never requested",
      )
      expect(request.questions[0]?.custom).toBe(false)
      yield* question.reply({ requestID: request.id, answers })
      const result = yield* Fiber.await(fiber)
      const messages = yield* sessions.messages({ sessionID: session.id })
      const approved = answers.length === 1 && answers[0]?.length === 1 && answers[0][0] === "Yes"
      expect(Exit.isSuccess(result)).toBe(approved)
      if (!approved) {
        expect(messages).toHaveLength(1)
        if (Exit.isFailure(result)) {
          expect(
            result.cause.reasons.some(
              (reason) => Cause.isDieReason(reason) && Schema.is(Question.RejectedError)(reason.defect),
            ),
          ).toBe(true)
        }
        return
      }
      expect(messages).toHaveLength(2)
      expect(messages[1]?.info).toMatchObject({
        role: "user",
        agent: "general",
        model: message.role === "user" ? message.model : undefined,
      })
      expect(messages[1]?.parts).toContainEqual(
        expect.objectContaining({ type: "text", synthetic: true, text: expect.stringContaining("has been approved") }),
      )
      expect(yield* question.list()).toEqual([])
    }),
  )
}
