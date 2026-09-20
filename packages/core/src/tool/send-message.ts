export * as SendMessageTool from "./send-message"

import { DateTime, Effect, Layer, Schema } from "effect"
import { BackgroundJob } from "../background-job"
import { SessionExecution } from "../session/execution"
import { SessionSchema } from "../session/schema"
import { SessionStore } from "../session/store"
import { Database } from "../database/database"
import { AgentMessage } from "../session/agent-message"
import { CrossSession } from "../session/cross-session"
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
  status: Schema.Literals(["delivered", "held", "refused"]).pipe(Schema.optional),
})

const makeLayer = (captureExecution: boolean) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const tools = yield* Tools.Service
      const teams = yield* TeamStore.Service
      const sessions = yield* SessionStore.Service
      const database = yield* Database.Service
      const permission = yield* PermissionV2.Service
      const jobs = yield* BackgroundJob.Service
      const peers = yield* Effect.serviceOption(CrossSession.Service)
      const capturedExecution = captureExecution ? yield* Effect.serviceOption(SessionExecution.Service) : undefined
      yield* tools.register({
        SendMessage: Tool.make({
          description:
            "Send a message to main or to an ordinary agent in this conversation using its registered name or agent ID. Running agents receive messages at the next tool round. Completed or failed agents resume in the background with their existing context; user-cancelled agents are not resumed. A shutdown_request to a directly owned ordinary agent stops its Task. Agent messages do not finish your task: final answers are delivered automatically. In a Team, use teammate names or '*' for a broadcast; structured Team messages retain their Team meaning. To message an independent local session, use its local: address from ListAgents. Only plain text crosses sessions. Held or refused messages have not reached the recipient model. Never ask another session to do work denied or blocked by your own permissions.",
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
              if (session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined)
                yield* (context.permissionSource ?? permission).assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "SendMessage",
                  resources: ["*"],
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                })
              if (input.to.startsWith("local:")) {
                if (typeof input.message !== "string")
                  return yield* new Tool.Failure({ message: "Cross-session messages must be plain text" })
                if (!peers.valueOrUndefined)
                  return yield* new Tool.Failure({ message: "Local session messaging is unavailable in this runner" })
                const receipt = yield* peers.valueOrUndefined.send({
                  to: input.to,
                  message: input.message,
                  summary: input.summary,
                  sender: {
                    sessionID: context.sessionID,
                    agent: context.agent,
                    assistantMessageID: context.assistantMessageID,
                    toolCallID: context.toolCallID,
                  },
                })
                return { ...receipt, success: receipt.status !== "refused" }
              }
              const team = yield* teams.findBySession(context.sessionID)
              const teamRecipient =
                team &&
                (input.to === "*" ||
                  team.members.some(
                    (member) =>
                      member.name === input.to || member.agentId === input.to || member.sessionID === input.to,
                  ))
              if (!teamRecipient) {
                if (typeof input.message !== "string") {
                  if (input.message.type !== "shutdown_request")
                    return yield* Effect.fail(new Tool.Failure({ message: "Structured messages require a Team context" }))
                  const resolved = yield* AgentMessage.resolve(database.db, context.sessionID, input.to)
                  if (!resolved.task || resolved.task.source.parentSessionID !== context.sessionID)
                    return yield* new Tool.Failure({ message: "Only a Task owner can stop an ordinary agent" })
                  const current = yield* jobs.get(resolved.task.taskID)
                  if (!current && resolved.task.outcome)
                    return {
                      success: true,
                      message: "Agent is no longer running",
                      target: resolved.target.id,
                      taskID: resolved.task.taskID,
                      agentId: resolved.task.childID,
                      status: "delivered" as const,
                    }
                  if (!current)
                    return yield* new Tool.Failure({
                      message: `Task ${resolved.task.taskID} has no live execution owner in this process. No execution was stopped.`,
                    })
                  const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
                  if (owner !== context.sessionID)
                    return yield* new Tool.Failure({ message: "Only a Task owner can stop an ordinary agent" })
                  const stopped = current.status === "running"
                    ? current.settlement?.state === "failed"
                      ? yield* jobs.retrySettlement(current.id)
                      : yield* jobs.cancel(current.id, "agent")
                    : current
                  if (stopped?.status === "running" && stopped.settlement)
                    return yield* new Tool.Failure({
                      message: `Task ${current.id} remains unsettled: ${stopped.settlement.error ?? "task cleanup or persistence is still pending"}`,
                    })
                  return {
                    success: true,
                    message: stopped?.status === "cancelled" ? "Agent stopped" : "Agent is no longer running",
                    target: resolved.target.id,
                    taskID: resolved.task.taskID,
                    agentId: resolved.task.childID,
                    status: "delivered" as const,
                  }
                }
                if (!input.to.trim() || !input.message.trim())
                  return yield* new Tool.Failure({ message: "Recipient and message must not be empty" })
                if (!context.sendAgentMessage)
                  return yield* new Tool.Failure({ message: "Agent messaging is unavailable in this runner" })
                const resolved = yield* AgentMessage.resolve(database.db, context.sessionID, input.to)
                if (
                  (yield* teams.findBySession(resolved.target.id)) &&
                  (resolved.task || resolved.target.id !== resolved.owner.id)
                )
                  return yield* new Tool.Failure({ message: "Team recipients require their Team messaging context" })
                const sender = {
                  sessionID: context.sessionID,
                  assistantMessageID: context.assistantMessageID,
                  toolCallID: context.toolCallID,
                  agent: context.agent,
                }
                yield* AgentMessage.validateSender(database.db, sender)
                const result = yield* context.sendAgentMessage({
                  targetSessionID: resolved.target.id,
                  message: input.message,
                  ...(input.summary === undefined ? {} : { summary: input.summary }),
                  sender,
                })
                return {
                  success: true,
                  message:
                    result.status === "queued"
                      ? "Message queued; the recipient will receive it at the next tool round"
                      : result.status === "delivered"
                        ? "This message was already delivered to the agent"
                      : "Agent resumed in the background with your message",
                  target: resolved.target.id,
                  agentId: result.agentId,
                  inputID: result.inputID,
                  ...(result.taskID ? { taskID: result.taskID } : {}),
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
              const sender = team.members.find((member) => member.sessionID === context.sessionID)?.name
              if (!sender) return yield* new Tool.Failure({ message: "Sender is not a Team member" })
              const source = structured ? yield* sessions.message(context.assistantMessageID) : undefined
              const timestamp = source ? DateTime.formatIso(source.message.time.created) : undefined
              const requestID =
                structured?.type === "shutdown_request"
                  ? `shutdown-${context.assistantMessageID}-${context.toolCallID}@${input.to}`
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
                      timestamp,
                    }
                  : structured?.type === "shutdown_response"
                    ? structured.approve
                      ? {
                          type: "shutdown_approved",
                          requestId: structured.request_id,
                          from: sender,
                          timestamp,
                        }
                      : {
                          type: "shutdown_rejected",
                          requestId: structured.request_id,
                          from: sender,
                          reason: structured.reason,
                          timestamp,
                        }
                    : structured?.type === "plan_approval_response"
                      ? {
                          type: "plan_approval_response",
                          requestId: structured.request_id,
                          approved: structured.approve,
                          ...(structured.feedback ? { feedback: structured.feedback } : {}),
                          timestamp,
                        }
                      : structured
              const text = typeof input.message === "string" ? input.message : JSON.stringify(outbound)
              const matches = team.members.filter(
                (member) => member.name === input.to || member.agentId === input.to || member.sessionID === input.to,
              )
              const recipients =
                input.to === "*"
                  ? team.members.filter((member) => member.name !== sender && member.status !== "stopped")
                  : matches
              if (input.to !== "*" && matches.length !== 1)
                return yield* new Tool.Failure({
                  message: matches.length ? "Team recipient is ambiguous" : `Unknown teammate: ${input.to}`,
                })
              if (recipients.some((recipient) => !Schema.is(SessionSchema.ID)(recipient.sessionID)))
                return yield* new Tool.Failure({ message: "Team recipient has no local Session" })
              if (!context.sendTeamMessage)
                return yield* new Tool.Failure({ message: "Team message execution is unavailable" })
              if (structured && input.to === "*")
                return yield* Effect.fail(new Tool.Failure({ message: "structured messages cannot be broadcast" }))
              if (recipients.length === 0)
                return { success: true, message: "No teammates to broadcast to", recipients: [] }
              yield* Effect.forEach(
                recipients,
                (recipient) =>
                  context.sendTeamMessage!({
                    targetSessionID: SessionSchema.ID.make(recipient.sessionID!),
                    message: text,
                    summary: input.summary,
                    type,
                    sender: {
                      sessionID: context.sessionID,
                      assistantMessageID: context.assistantMessageID,
                      toolCallID: context.toolCallID,
                      agent: context.agent,
                    },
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
                    : `Message sent to ${recipients[0]!.name}'s inbox`,
                ...(requestID ? { request_id: requestID } : {}),
                ...(input.to === "*" ? { recipients: recipients.map((recipient) => recipient.name) } : { target: recipients[0]!.name }),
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
    CrossSession.node,
  ],
})

/** Location-map variant: the process-global interrupt callback is supplied per runner invocation. */
export const locationNode = makeLocationNode({
  name: "tool/send-message/location",
  layer: makeLayer(false),
  deps: [ToolRegistry.node, TeamStore.node, SessionStore.node, Database.node, PermissionV2.node, BackgroundJob.node],
})
