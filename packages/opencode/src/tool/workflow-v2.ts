export * as WorkflowV2Tools from "./workflow-v2"

import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { eq } from "drizzle-orm"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { makeLocationNode } from "@opencode-ai/core/effect/app-node"
import { Location } from "@opencode-ai/core/location"
import { ModelV2 } from "@opencode-ai/core/model"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionFork } from "@opencode-ai/core/session/fork"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { Tool } from "@opencode-ai/core/tool/tool"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { Tools } from "@opencode-ai/core/tool/tools"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { EffectBridge } from "@/effect/bridge"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import { MessageID, SessionID } from "@/session/schema"
import type { DynamicWorkflowHost } from "@/dynamic-workflow/runtime"
import { Parameters, type WorkflowDefinition } from "./workflow"
import DESCRIPTION from "./workflow.txt"

type Input = {
  readonly definition: () => Effect.Effect<WorkflowDefinition>
  readonly project?: Project.Interface
}

export const make = (input: Input) =>
  Effect.gen(function* () {
    const permission = yield* PermissionV2.Service
    const sessions = yield* SessionStore.Service
    const agents = yield* AgentV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const projects = input.project ?? (yield* Project.Service)
    return Tool.make({
      description: DESCRIPTION,
      input: Parameters,
      output: Schema.Struct({
        title: Schema.String,
        metadata: Schema.Record(Schema.String, Schema.Unknown),
        output: Schema.String,
      }),
      toModelOutput: ({ output }) => [{ type: "text" as const, text: output.output }],
      execute: (params, context) =>
        Effect.gen(function* () {
          const spawn = context.spawnAgent
          if (!spawn) return yield* new Tool.Failure({ message: "Dynamic Workflow requires the V2 subagent runner" })
          const parent = yield* sessions.get(context.sessionID)
          if (!parent) return yield* new Tool.Failure({ message: "Workflow host session was not found" })
          const assistant = yield* sessions.message(context.assistantMessageID)
          const parentModel =
            context.model ?? (assistant?.message.type === "assistant" ? assistant.message.model : parent.model)
          if (!parentModel) return yield* new Tool.Failure({ message: "Workflow host model was not found" })
          const project = yield* projects.get(location.project.id)
          if (!project) return yield* new Tool.Failure({ message: "Workflow project was not found" })
          const inherited = yield* sessions.permissions(context.sessionID)
          const definitionRules = (yield* agents.get(context.agent))?.permissions ?? []
          return yield* Effect.gen(function* () {
            const definition = yield* input.definition()
            const bridge = yield* EffectBridge.make()
            const host: Pick<DynamicWorkflowHost, "task" | "notifyFinished"> = {
              task: {
                execute: (task, childContext) =>
                  Effect.gen(function* () {
                    const agent = AgentV2.ID.make(task.subagent_type)
                    if (!(yield* agents.get(agent))) return yield* Effect.die(`Unknown agent type: ${agent}`)
                    const requestedModel = childContext.extra?.dynamicWorkflowModel
                    const parsed =
                      typeof requestedModel === "string" && requestedModel.includes("/")
                        ? ModelV2.parse(requestedModel)
                        : undefined
                    const model =
                      typeof requestedModel === "string"
                        ? {
                            providerID: parsed?.providerID ?? parentModel.providerID,
                            id: parsed?.modelID ?? ModelV2.ID.make(requestedModel),
                          }
                        : undefined
                    const budget = childContext.extra?.dynamicWorkflowMaxTokens
                    const metadata = {
                      dynamicWorkflow: {
                        workflowID: childContext.extra?.dynamicWorkflowID,
                        agentID: childContext.extra?.dynamicWorkflowAgentID,
                        attemptID: childContext.extra?.dynamicWorkflowAttemptID,
                        hostSessionID: context.sessionID,
                        interactive: childContext.extra?.dynamicWorkflowInteractive === true,
                        allowedTools: childContext.extra?.dynamicWorkflowAllowedTools,
                        outputTokenBudget: budget,
                      },
                    }
                    const stopped = Effect.callback<never>((resume) => {
                      const abort = () => resume(Effect.interrupt)
                      if (childContext.abort.aborted) abort()
                      if (!childContext.abort.aborted)
                        childContext.abort.addEventListener("abort", abort, { once: true })
                      return Effect.sync(() => childContext.abort.removeEventListener("abort", abort))
                    })
                    const outcome = yield* spawn({
                      agent,
                      prompt: task.prompt,
                      description: task.description,
                      model,
                      permissions: inherited,
                      metadata,
                      isolation: childContext.extra?.dynamicWorkflowIsolation === "worktree" ? "worktree" : undefined,
                      maxOutputTokens: typeof budget === "number" ? budget : undefined,
                    }).pipe(Effect.raceFirst(stopped), Effect.exit)
                    if (Exit.isFailure(outcome)) {
                      // Cancellation settles the child before this snapshot; restart must retain its actual spend.
                      const children = yield* database.db
                        .select({ id: SessionTable.id, metadata: SessionTable.metadata })
                        .from(SessionTable)
                        .where(eq(SessionTable.parent_id, context.sessionID))
                        .all()
                        .pipe(Effect.orDie)
                      const id = children.find((row) => {
                        const value = row.metadata?.dynamicWorkflow
                        return (
                          typeof value === "object" &&
                          value !== null &&
                          "attemptID" in value &&
                          value.attemptID === metadata.dynamicWorkflow.attemptID
                        )
                      })?.id
                      const child = id ? yield* sessions.get(SessionSchema.ID.make(id)) : undefined
                      const tokens = child?.tokens
                      return {
                        title: task.description,
                        metadata: { sessionId: id },
                        output: "",
                        error: Cause.pretty(outcome.cause),
                        errorReason: Cause.squash(outcome.cause) instanceof SessionFork.WorktreeCreationError
                          ? "worktree-failed" as const : "runagent-threw" as const,
                        usage: {
                          outputTokens: tokens ? tokens.output + tokens.reasoning : 0,
                          tokenCount: tokens
                            ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
                            : 0,
                          toolCount: 0,
                          sessionId: id,
                        },
                      }
                    }
                    const result = outcome.value
                    if (result.status !== "completed")
                      return yield* Effect.die("Workflow child did not return its result")
                    const transcript = yield* sessions.context(SessionSchema.ID.make(result.taskID)).pipe(Effect.orDie)
                    const last = transcript.findLast((message) => message.type === "assistant")
                    const child = yield* sessions.get(SessionSchema.ID.make(result.taskID))
                    const tokens = child?.tokens
                    return {
                      title: task.description,
                      metadata: { sessionId: result.taskID, worktree: result.worktree },
                      output: result.output,
                      error: last?.type === "assistant" ? last.error?.message : undefined,
                      usage: {
                        outputTokens: tokens ? tokens.output + tokens.reasoning : result.usage.output_tokens,
                        tokenCount: tokens
                          ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
                          : result.totalTokens,
                        toolCount: result.totalToolUseCount,
                        sessionId: result.taskID,
                        model: last?.type === "assistant" ? `${last.model.providerID}/${last.model.id}` : undefined,
                      },
                    }
                  }),
              },
              notifyFinished(run, message) {
                bridge.fork(
                  SessionInput.admit(database.db, events, {
                    // The progress bridge deduplicates terminal events. A resumed run can finish in the same state again.
                    id: SessionMessage.ID.make(`msg_workflow_notification_${run.runId}_${SessionMessage.ID.create()}`),
                    sessionID: context.sessionID,
                    prompt: Prompt.make({
                      text: message,
                      system: "Write a delivery report for this background Workflow in the conversation's language: completed work, actual deliverables and usage when provided, supplied verification results, and remaining limitations or failures. Do not merely acknowledge the status. Clearly identify missing evidence. Do not poll, restart, or dispatch work. After reporting, return to idle.",
                    }),
                    delivery: "queue",
                    metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
                    provenance: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
                  }).pipe(Effect.catch((error) => Effect.logError("Failed to admit workflow completion", error))),
                )
              },
            }
            return yield* definition.execute(params, {
              sessionID: SessionID.make(context.sessionID),
              messageID: MessageID.make(context.assistantMessageID),
              callID: context.toolCallID,
              agent: context.agent,
              abort: new AbortController().signal,
              messages: [],
              metadata: () => Effect.void,
              extra: { workflowHost: host, dynamicWorkflowInteractive: context.subagentPolicy?.interactive === true },
              ask: (request) =>
                Effect.gen(function* () {
                  // Pre-mode sessions have no launch rule. The Agent's generic default allow is not a UI launch grant.
                  // This call-local ask still yields to deny rules and an existing session-scoped Workflow grant.
                  if (
                    request.permission === "workflow.start" &&
                    context.subagentPolicy?.interactive === true &&
                    parent.metadata?.permissionMode !== "bypassPermissions" &&
                    ![...inherited, ...definitionRules.filter((rule) => rule.action === "workflow.start")].some(
                      (rule) =>
                        Wildcard.match(request.permission, rule.action) &&
                        request.patterns.some((resource) => Wildcard.match(resource, rule.resource)),
                    )
                  )
                    yield* permission.setToolHookDecision?.({
                      sessionID: context.sessionID,
                      callID: context.toolCallID,
                      behavior: "ask",
                    }) ?? Effect.void
                  yield* permission
                    .assert({
                      sessionID: context.sessionID,
                      agent: context.agent,
                      action: request.permission,
                      resources: request.patterns,
                      save: request.always,
                      metadata: request.metadata,
                      source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                    })
                    .pipe(Effect.orDie)
                }),
            })
          }).pipe(
            Effect.provideService(InstanceRef, { directory: location.directory, worktree: project.worktree, project }),
            Effect.provideService(WorkspaceRef, location.workspaceID),
          )
        }),
    })
  })

export const node = (input: Input) =>
  makeLocationNode({
    name: "tool/workflow-v2",
    layer: Layer.effectDiscard(
      Effect.gen(function* () {
        const tools = yield* Tools.Service
        const tool = yield* make(input)
        yield* tools.register({ workflow: tool }).pipe(Effect.orDie)
      }),
    ),
    deps: [
      ToolRegistry.toolsNode,
      PermissionV2.node,
      SessionStore.node,
      AgentV2.node,
      Database.node,
      EventV2.node,
      Location.node,
      Project.node,
    ],
  })
