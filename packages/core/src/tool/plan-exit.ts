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
import { TeamStore } from "../team-store"
import { SessionSchema } from "../session/schema"
import { TeamPlan } from "../session/team-plan"
import { updateMetadata } from "../session/info"
import { PermissionModeRules } from "@opencode-ai/schema/permission-mode"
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
          const team =
            session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
              ? TeamStore.taskBinding(session.metadata)
              : undefined
          if (team && team.leadSessionID !== session.id) {
            if (!TeamPlan.active(session.id, session.metadata))
              return yield* new ToolFailure({ message: "This teammate is not waiting for plan approval" })
            if (!plan.trim())
              return yield* new ToolFailure({
                message: "Write the completed plan file before requesting lead approval",
              })
            if (!context.sendTeamMessage)
              return yield* new ToolFailure({ message: "Team plan approval is unavailable" })
            const approval = yield* context.sendTeamMessage({
              targetSessionID: SessionSchema.ID.make(team.leadSessionID),
              type: "plan_approval_request",
              message: JSON.stringify({
                type: "plan_approval_request",
                plan,
                planFilePath,
                requestId: TeamPlan.requestID(
                  context.sessionID,
                  context.assistantMessageID,
                  context.toolCallID,
                  team.leadSessionID,
                ),
              }),
              summary: "Plan ready for lead approval",
              sender: {
                sessionID: context.sessionID,
                assistantMessageID: context.assistantMessageID,
                toolCallID: context.toolCallID,
                agent: context.agent,
              },
            })
            if (!approval.planApproved)
              return yield* new ToolFailure({ message: "The lead has not approved this plan" })
            return {
              title: "Plan approved by team lead",
              output:
                "The team lead received and approved the plan. Continue implementation using the existing tool permissions. This approval does not grant edit, command, or MCP permissions.",
            }
          }
          const interactive = session.metadata?.interactive === true && !session.parentID &&
            session.metadata.staticWorkflow === undefined && session.metadata.dynamicWorkflow === undefined
          yield* permissions.assert({
            action: name,
            resources: [planFilePath],
            save: [],
            metadata: { plan, planFilePath },
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            ...(interactive ? { forcePrompt: true } : {}),
          })
          if (interactive)
            yield* updateMetadata(
              database,
              events,
              session.id,
              (metadata) => metadata.permissionMode === "plan" ? { ...metadata, permissionMode: "default" } : metadata,
              undefined,
              (rules, metadata) => metadata.permissionMode === "plan"
                ? [
                    ...PermissionModeRules.autoRules.map((rule) => ({
                      permission: rule.action,
                      pattern: rule.resource,
                      action: rule.action === "edit" ? "ask" as const : rule.effect,
                      origin: rule.origin,
                    })),
                    ...rules.filter((rule) => rule.origin !== "mode"),
                  ]
                : rules,
            )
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
