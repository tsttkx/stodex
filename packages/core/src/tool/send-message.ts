export * as SendMessageTool from "./send-message"

import { Effect, Layer, Schema } from "effect"
import { SessionExecution } from "../session/execution"
import { SessionStore } from "../session/store"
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
})

const makeLayer = (captureExecution: boolean) => Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const teams = yield* TeamStore.Service
    const sessions = yield* SessionStore.Service
    const capturedExecution = captureExecution ? yield* Effect.serviceOption(SessionExecution.Service) : undefined
    yield* tools.register({
      SendMessage: Tool.make({
        description: "Send a durable message to a local team member or broadcast to all teammates.",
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
            if (!team)
              return yield* Effect.fail(new Tool.Failure({ message: "Not in a team context. Create a team first." }))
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
              return yield* Effect.fail(new Tool.Failure({ message: 'shutdown_response must be sent to "team-lead"' }))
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
              error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
            ),
          ),
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/send-message",
  layer: makeLayer(true),
  deps: [ToolRegistry.node, TeamStore.node, SessionStore.node, SessionExecution.node],
})

/** Location-map variant: the process-global interrupt callback is supplied per runner invocation. */
export const locationNode = makeLocationNode({
  name: "tool/send-message/location",
  layer: makeLayer(false),
  deps: [ToolRegistry.node, TeamStore.node, SessionStore.node],
})
