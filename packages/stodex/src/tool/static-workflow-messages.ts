export * as StaticWorkflowMessages from "./static-workflow-messages"

import path from "node:path"
import { Effect, Schema } from "effect"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { Location } from "@stodex-ai/core/location"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { ListAgentsTool } from "@stodex-ai/core/tool/list-agents"
import { SendMessageTool } from "@stodex-ai/core/tool/send-message"
import { Tool } from "@stodex-ai/core/tool/tool"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

const Output = Schema.Struct({
  structured: Schema.Unknown,
  content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
})

export const make = Effect.fn("StaticWorkflowMessages.make")(function* (input: {
  location: Location.Info
  background: BackgroundJob.Interface
  task: Tool.AnyTool
}) {
  const sessions = yield* SessionStore.Service
  const legacy = yield* Session.Service
  const permission = yield* PermissionV2.Service
  const ordinarySend = yield* SendMessageTool.make()
  const ordinaryList = yield* ListAgentsTool.make
  const forward = (tool: Tool.AnyTool, name: string, args: unknown, context: Tool.Context) =>
    Tool.settle(tool, { type: "tool-call", id: context.toolCallID, name, input: args }, context).pipe(
      Effect.map((result) => ({
        structured: result.structured,
        content: result.content.filter((part) => part.type === "text"),
      })),
    )

  return {
    SendMessage: Tool.make({
      description: `${Tool.definition("SendMessage", ordinarySend).description} For a Static Workflow, send plain text to its coordinator session ID from Task or ListAgents.static_workflows. Only that execution's controlling conversation may do so. The message is durably queued for its next model turn; delivery does not mean the requested change has been applied. Workflow workers and reviewers remain outside ordinary messaging.`,
      searchHint: "send messages to agent teammates workflow coordinator",
      shouldDefer: true,
      input: SendMessageTool.Input,
      output: Output,
      structured: Schema.Unknown,
      toStructuredOutput: ({ output }) => output.structured,
      toModelOutput: ({ output }) => output.content,
      execute: (args, context) =>
        Effect.gen(function* () {
          const child = Schema.is(SessionSchema.ID)(args.to) ? yield* sessions.get(args.to) : undefined
          const workflow = child?.metadata?.staticWorkflow
          if (!child || workflow === undefined) return yield* forward(ordinarySend, "SendMessage", args, context)
          yield* (context.permissionSource ?? permission).assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "SendMessage",
            resources: ["*"],
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          })
          const { coordinatorSessionScope, getCoordinatorExecution, coordinatorSessionCanControl } =
            yield* Effect.promise(() => import("./coordinator-state"))
          const scoped = coordinatorSessionScope(input.location.directory, child.id)
          const execution = scoped ? getCoordinatorExecution(input.location.directory, scoped.execution_id) : undefined
          if (
            !execution ||
            scoped?.role !== "coordinator" ||
            !workflow ||
            typeof workflow !== "object" ||
            !("executionID" in workflow) ||
            workflow.executionID !== execution.id ||
            !("role" in workflow) ||
            workflow.role !== "coordinator" ||
            child.agent !== "coordinator" ||
            path.relative(input.location.directory, child.location.directory) !== "" ||
            !coordinatorSessionCanControl(execution, context.sessionID)
          )
            return yield* new Tool.Failure({
              message: "Static Workflow messages require the owning conversation and its bound coordinator session",
            })
          if (typeof args.message !== "string" || !args.message.trim())
            return yield* new Tool.Failure({
              message:
                "Static Workflow corrections must be non-empty plain text. Use coordinator_control for execution controls.",
            })
          const job = yield* input.background.get(child.id)
          if (job?.status === "cancelled")
            return yield* new Tool.Failure({
              message: "The Static Workflow coordinator was stopped; SendMessage does not restart a cancelled task",
            })
          if (!job && "status" in workflow && workflow.status === "running")
            return yield* new Tool.Failure({
              message:
                "This coordinator has no live execution owner in this process. Resume its existing Task explicitly before sending a correction.",
            })
          const result = yield* forward(
            input.task,
            "Task",
            {
              description: args.summary?.trim() || "Update workflow requirements",
              prompt: args.message,
              subagent_type: "coordinator",
              task_id: child.id,
              execution_id: execution.id,
              run_in_background: true,
            },
            context,
          )
          const delivered = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              metadata: Schema.Struct({
                coordinatorSteeringMessageID: Schema.String,
              }),
            }),
          )(result.structured).pipe(
            Effect.mapError(
              () =>
                new Tool.Failure({ message: "Static Workflow did not confirm durable admission of this correction" }),
            ),
          )
          const receipt = {
            success: true,
            target: child.id,
            taskID: child.id,
            inputID: delivered.metadata.coordinatorSteeringMessageID,
            message:
              "Message durably queued for the Static Workflow coordinator's next model turn. The requirement change has not yet been confirmed as applied.",
          }
          return {
            structured: receipt,
            content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
          }
        }).pipe(Effect.mapError((error) => Tool.executionFailure(error, "Static Workflow message failed"))),
    }),
    ListAgents: Tool.make({
      description: `${Tool.definition("ListAgents", ordinaryList).description} Also lists Static Workflow coordinators controlled by this conversation separately under static_workflows; use their exact address with SendMessage to correct requirements.`,
      searchHint: "discover local sessions and reachable agents workflow coordinators",
      shouldDefer: true,
      input: Schema.Struct({}),
      output: Output,
      structured: Schema.Unknown,
      toStructuredOutput: ({ output }) => output.structured,
      toModelOutput: ({ output }) => output.content,
      execute: (args, context) =>
        Effect.gen(function* () {
          const result = yield* forward(ordinaryList, "ListAgents", args, context)
          const ordinary = yield* Schema.decodeUnknownEffect(ListAgentsTool.Output)(result.structured).pipe(
            Effect.mapError((error) => new Tool.Failure({ message: error.message })),
          )
          const { listCoordinatorExecutions, coordinatorSessionCanControl, coordinatorControlSessionIDs, coordinatorSessionScope } =
            yield* Effect.promise(() => import("./coordinator-state"))
          const workflows = yield* Effect.forEach(
            listCoordinatorExecutions(input.location.directory, context.sessionID).filter(
              (execution) =>
                coordinatorSessionCanControl(execution, context.sessionID) &&
                ["active", "pausing", "paused"].includes(execution.status),
            ),
            (execution) =>
              Effect.gen(function* () {
                const children = yield* Effect.forEach(coordinatorControlSessionIDs(execution), (id) =>
                  legacy.children(SessionID.make(id), { includeForkTranscript: false }),
                )
                return yield* Effect.forEach(
                  children.flat().filter((child) => {
                    const scoped = coordinatorSessionScope(input.location.directory, child.id)
                    return (
                      scoped?.role === "coordinator" &&
                      scoped.execution_id === execution.id &&
                      path.relative(input.location.directory, child.directory) === ""
                    )
                  }),
                  (child) =>
                    Effect.gen(function* () {
                      const job = yield* input.background.get(child.id)
                      return {
                        sessionID: child.id,
                        address: child.id,
                        name: execution.label ?? execution.id,
                        executionID: execution.id,
                        role: "coordinator",
                        status: job?.status ?? "unavailable",
                      }
                    }),
                )
              }),
          )
          const structured = { ...ordinary, static_workflows: workflows.flat() }
          return { structured, content: [{ type: "text" as const, text: JSON.stringify(structured) }] }
        }).pipe(Effect.mapError((error) => Tool.executionFailure(error, "Static Workflow discovery failed"))),
    }),
  }
})
