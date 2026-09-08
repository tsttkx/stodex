export * as PlanEnterTool from "./plan-enter"

import { ToolFailure } from "@opencode-ai/llm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { SessionEvent } from "../session/event"
import { SessionMessage } from "../session/message"
import { SessionStore } from "../session/store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "EnterPlanMode"
export const Input = Schema.Struct({})
export const Output = Schema.Struct({ message: Schema.String })

const message = "Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach."

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const sessions = yield* SessionStore.Service
    const events = yield* EventV2.Service
    yield* tools
      .register({
        [name]: Tool.make({
          description: "Requests entry into plan mode for complex tasks requiring exploration and design.",
          searchHint: "switch to plan mode to design an approach before coding",
          shouldDefer: true,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [
            {
              type: "text",
              text: `${output.message}\n\nIn plan mode, focus on read-only exploration and write only the plan file. When ready, use ExitPlanMode to request implementation approval.`,
            },
          ],
          execute: (_input, context) =>
            Effect.gen(function* () {
              const session = yield* sessions.get(context.sessionID)
              if (!session) return yield* Effect.fail(new ToolFailure({ message: "Session not found" }))
              yield* events.publish(
                SessionEvent.AgentSwitched,
                {
                  sessionID: context.sessionID,
                  messageID: SessionMessage.ID.create(),
                  timestamp: yield* DateTime.now,
                  agent: "plan",
                },
                { metadata: { previousAgent: session.agent } },
              )
              return { message }
            })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: String(error) })),
              ),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/plan-enter",
  layer,
  deps: [ToolRegistry.node, EventV2.node, SessionStore.node],
})
