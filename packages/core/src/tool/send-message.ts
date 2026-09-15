export * as SendMessageTool from "./send-message"

import { Effect, Layer, Schema } from "effect"
import { SessionExecution } from "../session/execution"
import { SessionStore } from "../session/store"
import { SessionSchema } from "../session/schema"
import { SessionAgentTask } from "../session/agent-task"
import { Database } from "../database/database"
import { BackgroundJob } from "../background-job"
import { EventV2 } from "../event"
import { OrdinaryMessage } from "../session/ordinary-message"
import { AgentV2 } from "../agent"
import { PermissionV2 } from "../permission"
import { TeamStore } from "../team-store"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

const StructuredMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("shutdown_request"), reason: Schema.String.pipe(Schema.optional) }),
  Schema.Struct({
    type: Schema.Literal("shutdown_response"),
    request_id: Schema.String,
    approve: Schema.Boolean,
    reason: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    type: Schema.Literal("plan_approval_response"),
    request_id: Schema.String,
    approve: Schema.Boolean,
    feedback: Schema.String.pipe(Schema.optional),
  }),
])
const Input = Schema.Struct({
  to: Schema.String,
  summary: Schema.String.pipe(Schema.optional),
  message: Schema.Union([Schema.String, StructuredMessage]),
})
export const Output = Schema.Struct({
  success: Schema.Boolean,
  message: Schema.String,
  request_id: Schema.String.pipe(Schema.optional),
  target: Schema.String.pipe(Schema.optional),
  recipients: Schema.Array(Schema.String).pipe(Schema.optional),
  taskID: Schema.String.pipe(Schema.optional),
  inputID: Schema.String.pipe(Schema.optional),
  agentId: Schema.String.pipe(Schema.optional),
})

const makeLayer = (captureExecution: boolean) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const tools = yield* Tools.Service
      const teams = yield* TeamStore.Service
      const sessions = yield* SessionStore.Service
      const database = yield* Database.Service
      const jobs = yield* BackgroundJob.Service
      const events = yield* EventV2.Service
      const permission = yield* PermissionV2.Service
      const capturedExecution = captureExecution ? yield* Effect.serviceOption(SessionExecution.Service) : undefined
      yield* tools.register({
        SendMessage: Tool.make({
          description:
            "Send progress from an ordinary Task child to its direct parent using 'parent', '..', or the parent's session ID. Send follow-up instructions to your own child using the agentId returned by Task in this session. Ordinary messaging does not address siblings or unrelated sessions. In a Team, recipient names keep their Team meaning; send a durable message to a teammate or broadcast with '*'. Progress messages do not finish your Task; your final answer is delivered automatically to your parent.",
          searchHint: "send messages to agent teammates",
          shouldDefer: true,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.to.startsWith("bridge:") || input.to.startsWith("uds:"))
                return yield* Effect.fail(
                  new Tool.Failure({ message: "Remote and cross-session team messaging is unavailable in Stodex" }),
                )
              const session = yield* sessions.get(context.sessionID)
              if (!session) return yield* Effect.fail(new Tool.Failure({ message: "Session not found" }))
              const team = yield* teams.findBySession(context.sessionID)
              if (!team) {
                if (typeof input.message !== "string")
                  return yield* Effect.fail(new Tool.Failure({ message: "Structured messages require a Team context" }))
                if (input.to === "parent" || input.to === ".." || input.to === session.parentID) {
                  if (!session.parentID)
                    return yield* Effect.fail(
                      new Tool.Failure({ message: "This session has no parent Task to message" }),
                    )
                  return yield* OrdinaryMessage.sendToParent(database.db, events, jobs, {
                    sessionID: context.sessionID,
                    parentID: session.parentID,
                    agent: context.agent,
                    assistantMessageID: context.assistantMessageID,
                    toolCallID: context.toolCallID,
                    message: input.message,
                    summary: input.summary,
                  })
                }
                if (!context.spawnAgent || !permission.taskAuthorization)
                  return yield* Effect.fail(
                    new Tool.Failure({ message: "Ordinary agent follow-up is unavailable in this runner" }),
                  )
                const childID = yield* Schema.decodeUnknownEffect(SessionSchema.ID)(input.to).pipe(
                  Effect.mapError(
                    () =>
                      new Tool.Failure({
                        message:
                          "Ordinary SendMessage accepts 'parent', '..', your direct parent's session ID, or a child agentId returned by Task in your current session. Other recipient names and '*' broadcast require a Team context.",
                      }),
                  ),
                )
                const child = yield* sessions.get(childID)
                const latest = yield* SessionAgentTask.latest(database.db, childID)
                const source = yield* SessionAgentTask.findSource(database.db, {
                  parentSessionID: context.sessionID,
                  assistantMessageID: context.assistantMessageID,
                  toolCallID: context.toolCallID,
                })
                if (source && source.childID !== childID)
                  return yield* Effect.fail(
                    new Tool.Failure({ message: "This follow-up source already belongs to a different child agent" }),
                  )
                const task = source ? yield* SessionAgentTask.get(database.db, source.taskID) : latest
                if (
                  !child ||
                  child.parentID !== context.sessionID ||
                  !latest ||
                  !task ||
                  task.source.parentSessionID !== context.sessionID
                )
                  return yield* Effect.fail(
                    new Tool.Failure({
                      message:
                        childID === context.sessionID
                          ? "This is your current session, not a child agent. Continue your current task directly; ordinary SendMessage only accepts agentIds returned by Task in your own session."
                          : childID === session.parentID
                            ? "This is your parent session, not a child agent. Your final answer is delivered automatically to your parent; ordinary SendMessage only accepts agentIds returned by Task in your own session."
                            : session.parentID && child?.parentID === session.parentID
                              ? "This is a sibling session, not a child agent you launched. AgentIds inherited from your parent's history are not your child agents. Continue your assigned task and include this information in your final answer; it is delivered automatically to your parent."
                              : "Unknown ordinary child agent for this session",
                    }),
                  )
                const childAgent = AgentV2.ID.make(task.agent)
                if (child.agent !== undefined && child.agent !== childAgent)
                  return yield* Effect.fail(
                    new Tool.Failure({
                      message:
                        "The child agent configuration has changed; ordinary follow-up cannot use its previous task authorization",
                    }),
                  )
                const authorization = yield* permission.taskAuthorization({
                  sessionID: context.sessionID,
                  parentAgent: context.agent,
                  childAgent,
                  childSessionID: childID,
                })
                yield* permission.assert({
                  action: "task",
                  resources: [childAgent],
                  save: ["*"],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                  metadata: {
                    description: input.summary ?? task.description,
                    subagent_type: childAgent,
                    followupTo: childID,
                  },
                })
                const result = yield* context.spawnAgent({
                  followupTo: childID,
                  prompt: input.message,
                  description: input.summary ?? task.description,
                  toolCallID: context.toolCallID,
                  assistantMessageID: context.assistantMessageID,
                  sourceAgent: context.agent,
                  authorization,
                  name: task.name,
                  agent: childAgent,
                  runInBackground: true,
                })
                return {
                  success: true,
                  message:
                    result.status === "completed"
                      ? `Saved result from ${task.name}: ${result.output}`
                      : `Follow-up accepted by ${task.name}; its final answer will be delivered automatically`,
                  target: childID,
                  taskID: result.taskID,
                  agentId: result.agentId,
                  ...(result.inputID ? { inputID: result.inputID } : {}),
                }
              }
              if (typeof input.message === "string" && !input.summary?.trim())
                return yield* Effect.fail(new Tool.Failure({ message: "summary is required when message is a string" }))
              const structured = typeof input.message === "string" ? undefined : input.message
              if (structured?.type === "plan_approval_response" && team.leadSessionID !== context.sessionID)
                return yield* Effect.fail(
                  new Tool.Failure({
                    message: "Only the team lead can approve or reject plans",
                  }),
                )
              if (structured?.type === "shutdown_response" && input.to !== "team-lead")
                return yield* Effect.fail(
                  new Tool.Failure({ message: 'shutdown_response must be sent to "team-lead"' }),
                )
              if (structured?.type === "shutdown_response" && !structured.approve && !structured.reason?.trim())
                return yield* Effect.fail(
                  new Tool.Failure({ message: "reason is required when rejecting a shutdown request" }),
                )
              const type = structured?.type
              const sender = team.members.find((member) => member.sessionID === context.sessionID)?.name ?? "team-lead"
              const requestID =
                structured?.type === "shutdown_request"
                  ? `shutdown-${Date.now()}@${input.to}`
                  : structured && "request_id" in structured
                    ? structured.request_id
                    : undefined
              const outbound =
                structured?.type === "shutdown_request"
                  ? {
                      type: "shutdown_request",
                      requestId: requestID,
                      from: sender,
                      ...(structured.reason ? { reason: structured.reason } : {}),
                      timestamp: new Date().toISOString(),
                    }
                  : structured?.type === "shutdown_response"
                    ? structured.approve
                      ? {
                          type: "shutdown_approved",
                          requestId: structured.request_id,
                          from: sender,
                          timestamp: new Date().toISOString(),
                        }
                      : {
                          type: "shutdown_rejected",
                          requestId: structured.request_id,
                          from: sender,
                          reason: structured.reason,
                          timestamp: new Date().toISOString(),
                        }
                    : structured?.type === "plan_approval_response"
                      ? {
                          type: "plan_approval_response",
                          requestId: structured.request_id,
                          approved: structured.approve,
                          ...(structured.feedback ? { feedback: structured.feedback } : {}),
                          timestamp: new Date().toISOString(),
                        }
                      : structured
              const text = typeof input.message === "string" ? input.message : JSON.stringify(outbound)
              const recipients =
                input.to === "*"
                  ? team.members.filter((member) => member.name !== sender).map((member) => member.name)
                  : [input.to]
              if (structured && input.to === "*")
                return yield* Effect.fail(new Tool.Failure({ message: "structured messages cannot be broadcast" }))
              if (recipients.length === 0)
                return { success: true, message: "No teammates to broadcast to", recipients: [] }
              yield* Effect.forEach(
                recipients,
                (recipient) =>
                  teams.send({
                    teamName: team.name,
                    to: recipient,
                    from: sender,
                    text,
                    summary: input.summary,
                    type,
                  }),
                { discard: true },
              )
              if (structured?.type === "shutdown_response" && structured.approve) {
                const interrupt =
                  capturedExecution?._tag === "Some" ? capturedExecution.value.interrupt : context.interruptSession
                if (interrupt) yield* interrupt(context.sessionID).pipe(Effect.forkDetach, Effect.asVoid)
              }
              return {
                success: true,
                message:
                  input.to === "*"
                    ? `Message broadcast to ${recipients.length} teammate(s)`
                    : `Message sent to ${input.to}'s inbox`,
                ...(requestID ? { request_id: requestID } : {}),
                ...(input.to === "*" ? { recipients } : { target: input.to }),
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof Tool.Failure ||
                error instanceof PermissionV2.BlockedError ||
                error instanceof PermissionV2.CorrectedError ||
                error instanceof PermissionV2.DeclinedError
                  ? error
                  : new Tool.Failure({ message: String(error) }),
              ),
            ),
        }),
      })
    }).pipe(Effect.orDie),
  )

export const node = makeLocationNode({
  name: "tool/send-message",
  layer: makeLayer(true),
  deps: [
    ToolRegistry.node,
    TeamStore.node,
    SessionStore.node,
    SessionExecution.node,
    Database.node,
    PermissionV2.node,
    BackgroundJob.node,
    EventV2.node,
  ],
})

/** Location-map variant: the process-global interrupt callback is supplied per runner invocation. */
export const locationNode = makeLocationNode({
  name: "tool/send-message/location",
  layer: makeLayer(false),
  deps: [
    ToolRegistry.node,
    TeamStore.node,
    SessionStore.node,
    Database.node,
    PermissionV2.node,
    BackgroundJob.node,
    EventV2.node,
  ],
})
