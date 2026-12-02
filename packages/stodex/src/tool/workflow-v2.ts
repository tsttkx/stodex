export * as WorkflowV2Tools from "./workflow-v2"

import { Cause, Effect, Exit, Layer, Schema } from "effect"
import path from "node:path"
import { eq } from "drizzle-orm"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import { Global } from "@stodex-ai/core/global"
import { sharedPath, sharedWorkbench } from "@/workbench/shared"
import { Location } from "@stodex-ai/core/location"
import { ModelV2 } from "@stodex-ai/core/model"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { SessionV2 } from "@stodex-ai/core/session"
import { AgentUsage } from "@stodex-ai/core/session/agent-usage"
import { SessionInput } from "@stodex-ai/core/session/input"
import { SessionFork } from "@stodex-ai/core/session/fork"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionStore } from "@stodex-ai/core/session/store"
import { TeamStore } from "@stodex-ai/core/team-store"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { Tool } from "@stodex-ai/core/tool/tool"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { Tools } from "@stodex-ai/core/tool/tools"
import { Wildcard } from "@stodex-ai/core/util/wildcard"
import { Workbench } from "@stodex-ai/schema/workbench"
import { EffectBridge } from "@/effect/bridge"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import { MessageID, SessionID } from "@/session/schema"
import type { DynamicWorkflowHost } from "@/dynamic-workflow/runtime"
import { VisualWorkflowLaunch } from "@/workbench/launch"
import { makeWorkflowMediaTool } from "./workflow-media-v2"
import { Catalog } from "@stodex-ai/core/catalog"
import { workbenchConversations } from "@/workbench/conversation"
import { Parameters } from "./workflow-schema"
import type { WorkflowDefinition } from "./workflow"
import DESCRIPTION from "./workflow.txt"

type Input = {
  readonly definition: () => Effect.Effect<WorkflowDefinition>
  readonly project?: Project.Interface
}

export const make = (input: Input) =>
  Effect.gen(function* () {
    const permission = yield* PermissionV2.Service
    const mediaServices = yield* Effect.context<SessionV2.Service | SessionStore.Service | ToolRegistry.Service | PermissionV2.Service | Catalog.Service>()
    const sessions = yield* SessionStore.Service
    const agents = yield* AgentV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const workbenchConversation = yield* workbenchConversations
    const location = yield* Location.Service
    const global = yield* Global.Service
    const projects = input.project ?? (yield* Project.Service)
    const definition = {
      output: Schema.Struct({
        title: Schema.String,
        metadata: Schema.Record(Schema.String, Schema.Unknown),
        output: Schema.String,
      }),
      execute: (params: typeof Parameters.Type, context: Tool.Context) =>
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
            const visual = yield* VisualWorkflowLaunch
            const conversationID = visual ? yield* workbenchConversation(context.sessionID, location.directory) : context.sessionID
            const host: Pick<DynamicWorkflowHost, "task" | "notifyFinished" | "authorizeHttp" | "callMedia" | "readMedia" | "verifyMedia" | "canvasConversationID"> = {
              callMedia: visual ? yield* makeWorkflowMediaTool(context).pipe(Effect.provide(mediaServices)) : undefined,
              verifyMedia: visual ? async ref => {
                const { registerWorkflowMedia } = await import("@/workbench/media")
                return registerWorkflowMedia(location.directory, ref, file => bridge.promise((context.permissionSource ?? permission).assert({
                  sessionID: context.sessionID, agent: context.agent, action: "read", resources: [file], save: [file],
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                }).pipe(Effect.provide(mediaServices))))
              } : undefined,
              readMedia: visual ? async (ref, remaining, signal) => {
                const { projectMedia } = await import("@/workbench/media")
                const file = await projectMedia(location.directory, ref.path)
                if (file.mime !== ref.mime || !file.mime.startsWith(ref.kind + "/") || file.size > remaining)
                  throw new Error("Choose supported project media within the 25 MB model attachment limit")
                signal.throwIfAborted()
                await Effect.runPromise((context.permissionSource ?? permission).assert({
                  sessionID: context.sessionID, agent: context.agent, action: "read", resources: [file.file], save: [file.file],
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                }).pipe(Effect.provide(mediaServices)), { signal })
                signal.throwIfAborted()
                const checked = await projectMedia(location.directory, ref.path)
                if (checked.modified !== file.modified || checked.size !== file.size) throw new Error("The selected media changed during attachment")
                const data = await Bun.file(checked.file).slice(0, remaining + 1).arrayBuffer()
                if (data.byteLength !== checked.size) throw new Error("The selected media changed during attachment")
                return Buffer.from(data).toString("base64")
              } : undefined,
              canvasConversationID: visual ? conversationID : undefined,
              authorizeHttp: visual ? (request, signal) =>
                bridge.promise(Effect.gen(function* () {
                  const aborted = Effect.callback<never>((resume) => {
                    const abort = () => resume(Effect.interrupt)
                    if (signal.aborted) abort()
                    if (!signal.aborted) signal.addEventListener("abort", abort, { once: true })
                    return Effect.sync(() => signal.removeEventListener("abort", abort))
                  })
                  yield* permission.assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    action: "webfetch",
                    resources: [request.url],
                    save: [],
                    metadata: { workflowID: request.runId, method: request.method, dynamicWorkflow: true },
                    forcePrompt: request.method !== "GET" && request.method !== "HEAD",
                  }).pipe(Effect.raceFirst(aborted))
                })) : undefined,
              task: {
                execute: (task, childContext) =>
                  Effect.gen(function* () {
                    const agent = AgentV2.ID.make(task.subagent_type)
                    if (!(yield* agents.get(agent))) return yield* Effect.die(`Unknown agent type: ${agent}`)
                    const requestedModel = childContext.extra?.dynamicWorkflowModel
                    const requestedEffort =
                      typeof childContext.extra?.dynamicWorkflowEffort === "string" &&
                      childContext.extra.dynamicWorkflowEffort.trim()
                        ? ModelV2.VariantID.make(childContext.extra.dynamicWorkflowEffort.trim())
                        : undefined
                    const parsed =
                      typeof requestedModel === "string" && requestedModel.includes("/")
                        ? ModelV2.parse(requestedModel)
                        : undefined
                    const model =
                      typeof requestedModel === "string"
                        ? {
                            providerID: parsed?.providerID ?? parentModel.providerID,
                            id: parsed?.modelID ?? ModelV2.ID.make(requestedModel),
                            ...(requestedEffort ? { variant: requestedEffort } : {}),
                          }
                        : requestedEffort
                          ? {
                              providerID: parentModel.providerID,
                              id: parentModel.id,
                              variant: requestedEffort,
                            }
                          : undefined
                    const budget = childContext.extra?.dynamicWorkflowMaxTokens
                    const metadata = {
                      dynamicWorkflow: {
                        ...(visual ? { canvas: true } : {}),
                        workflowID: childContext.extra?.dynamicWorkflowID,
                        agentID: childContext.extra?.dynamicWorkflowAgentID,
                        attemptID: childContext.extra?.dynamicWorkflowAttemptID,
                        hostSessionID: context.sessionID,
                        interactive: childContext.extra?.dynamicWorkflowInteractive === true,
                        allowedTools: childContext.extra?.dynamicWorkflowAllowedTools,
                        outputTokenBudget: budget,
                        sampling: childContext.extra?.dynamicWorkflowSampling,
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
                      // Canvas nodes receive their declared task and upstream values, not the host chat transcript.
                      contextMode: visual ? "fresh" : undefined,
                      prompt: task.prompt,
                      files: Array.isArray(childContext.extra?.dynamicWorkflowImages) ? childContext.extra.dynamicWorkflowImages : undefined,
                      system: typeof childContext.extra?.dynamicWorkflowSystem === "string" ? childContext.extra.dynamicWorkflowSystem : undefined,
                      format: childContext.extra?.dynamicWorkflowSchema ? {
                        type: "json_schema", schema: childContext.extra.dynamicWorkflowSchema as Record<string, unknown>,
                      } : undefined,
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
                      const transcript = id ? yield* sessions.context(SessionSchema.ID.make(id)).pipe(Effect.orElseSucceed(() => [])) : []
                      return {
                        title: task.description,
                        metadata: { sessionId: id },
                        output: "",
                        error: Cause.pretty(outcome.cause),
                        errorReason: Cause.squash(outcome.cause) instanceof SessionFork.WorktreeCreationError
                          ? "worktree-failed" as const : "runagent-threw" as const,
                        usage: {
                          outputTokens: tokens ? tokens.output + tokens.reasoning : 0,
                          tokenCount: transcript.some(AgentUsage.isMeasured) && tokens
                            ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
                            : undefined,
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
                      structured: last?.type === "assistant" ? last.structured : undefined,
                      structuredExpected: !!childContext.extra?.dynamicWorkflowSchema,
                      error: last?.type === "assistant" ? last.error?.message : undefined,
                      usage: {
                        outputTokens: tokens ? tokens.output + tokens.reasoning : result.usage.output_tokens,
                        tokenCount: transcript.some(AgentUsage.isMeasured) ? tokens
                          ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
                          : result.totalTokens : undefined,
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
                    sessionID: conversationID,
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
    }
    return {
      workflow: Tool.make({
        description: DESCRIPTION,
        input: Parameters,
        ...definition,
        toModelOutput: ({ output }) => [{ type: "text" as const, text: output.output }],
      }),
      canvas_workflow_run: Tool.withPermission(Tool.make({
        description: "Run a saved canvas workflow graph in this conversation. Select draft or published, supply its exact revision and JSON args. Launch uses the workflow permission prompt. Then use canvas_workflow_status, canvas_workflow_result or canvas_workflow_stop with the returned runId.",
        searchHint: "launch run execute canvas workflow draft published",
        shouldDefer: true,
        input: Schema.Struct({
          id: Workbench.ID,
          expectedRevision: Schema.String,
          mode: Schema.Literals(["draft", "published"]),
          args: Schema.Json,
        }),
        output: Schema.Struct({ runId: Schema.String, message: Schema.String }),
        execute: (params, context) => Effect.gen(function* () {
          const folder = path.join(sharedPath(global.data), ".stodex", "workspace", "items")
          yield* permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "read",
            resources: [path.join(folder, `${params.id}.json`)],
            save: [path.join(folder, "*")],
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          }).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.fail(new Tool.Failure({ message: "Conversation was not found" }))))
          const { prepareCanvasRun } = yield* Effect.promise(() => import("@/workbench/runs"))
          const launch = yield* Effect.tryPromise({
            try: async () => prepareCanvasRun(await sharedWorkbench(global.data, location.directory), params),
            catch: (error) => new Tool.Failure({ message: error instanceof Error ? error.message : String(error) }),
          })
          const result = yield* definition.execute(launch, context).pipe(Effect.provideService(VisualWorkflowLaunch, true))
          const runId = result.metadata.runId
          if (typeof runId !== "string") return yield* new Tool.Failure({ message: result.output })
          return { runId, message: "Canvas workflow started. Completion is reported to this conversation. Use canvas_workflow_status for progress and canvas_workflow_result for recorded output." }
        }),
      }), "workflow.start"),
    }
  })

export const node = (input: Input) =>
  makeLocationNode({
    name: "tool/workflow-v2",
    layer: Layer.effectDiscard(
      Effect.gen(function* () {
        const tools = yield* Tools.Service
        yield* tools.register(yield* make(input)).pipe(Effect.orDie)
      }),
    ),
    deps: [
      ToolRegistry.toolsNode,
      Catalog.node,
      ToolRegistry.node,
      SessionV2.node,
      PermissionV2.node,
      SessionStore.node,
      TeamStore.node,
      AgentV2.node,
      Database.node,
      EventV2.node,
      Location.node,
      Global.node,
      Project.node,
    ],
  })
