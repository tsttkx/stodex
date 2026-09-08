export * as PlanExitTool from "./plan-exit"

import { DateTime, Effect, Layer, Schema } from "effect"
import { eq } from "drizzle-orm"
import { ToolFailure } from "@opencode-ai/llm"
import { makeLocationNode } from "../effect/app-node"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { PermissionV2 } from "../permission"
import { SessionEvent } from "../session/event"
import { SessionMessage } from "../session/message"
import { SessionPlan } from "../session/plan"
import { SessionStore } from "../session/store"
import { SessionTable } from "../session/sql"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "plan_exit"
export const Input = Schema.Struct({})
export const Output = Schema.Struct({ title: Schema.String, output: Schema.String })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const permissions = yield* PermissionV2.Service
    const events = yield* EventV2.Service
    const sessions = yield* SessionStore.Service
    const database = yield* Database.Service

    const tool = Tool.make({
      description: "Request approval to exit plan mode and begin implementing the completed plan.",
      searchHint: "request plan approval",
      input: Input,
      output: Output,
      execute: (_input, context) =>
        Effect.gen(function* () {
          const session = yield* sessions.get(context.sessionID)
          if (!session) return yield* Effect.fail(new ToolFailure({ message: "Session not found" }))
          const row = yield* database.db
            .select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
            .from(SessionTable)
            .where(eq(SessionTable.id, session.id))
            .get()
            .pipe(Effect.orDie)
          if (!row) return yield* Effect.fail(new ToolFailure({ message: "Session not found" }))
          const planFilePath = SessionPlan.getPlanFilePath(row)
          const file = Bun.file(planFilePath)
          const plan = yield* Effect.promise(async () => (await file.exists()) ? file.text() : "")
          yield* permissions.assert({
            action: name,
            resources: [planFilePath],
            save: [],
            metadata: { plan, planFilePath },
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          })
          yield* events.publish(
            SessionEvent.AgentSwitched,
            {
              sessionID: context.sessionID,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              agent: "general",
            },
            { metadata: { previousAgent: session.agent } },
          )
          return {
            title: "Starting implementation",
            output: "User approved the plan and requested implementation. Continue with the plan.",
          }
        }).pipe(
          Effect.mapError((error) =>
            error instanceof ToolFailure ||
              error instanceof PermissionV2.BlockedError ||
              error instanceof PermissionV2.CorrectedError ||
              error instanceof PermissionV2.DeclinedError
              ? error
              : new ToolFailure({ message: String(error) }),
          ),
        ),
    })
    yield* tools.register({ [name]: tool, ExitPlanMode: tool }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/plan-exit",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, EventV2.node, SessionStore.node, Database.node],
})
