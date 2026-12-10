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
import { sharedWorkbench } from "@/workbench/shared"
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
import { CanvasFields, canvasConfigurationHelp } from "@/workbench/canvas-authoring"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { EffectBridge } from "@/effect/bridge"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import { MessageID, SessionID } from "@/session/schema"
import type { DynamicWorkflowHost } from "@/dynamic-workflow/runtime"
import { CanvasLaunchAdmission, VisualWorkflowLaunch } from "@/workbench/launch"
import { makeWorkflowMediaTool } from "./workflow-media-v2"
import { Catalog } from "@stodex-ai/core/catalog"
import { checkCanvasModels } from "@/workbench/model-selection"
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
    const catalog = yield* Catalog.Service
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
            const authorizeFile = (file: string, action: "read" | "edit" = "read") => bridge.promise((context.permissionSource ?? permission).assert({
              sessionID: context.sessionID, agent: context.agent, action, resources: [file], save: [file],
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            }).pipe(Effect.provide(mediaServices)))
            const host: Pick<DynamicWorkflowHost, "task" | "notifyFinished" | "authorizeHttp" | "callMedia" | "readMedia" | "verifyMedia" | "filmDelivery" | "canvasConversationID" | "canvasAdmission"> = {
              filmDelivery: visual ? async (run, spec, signal, sources) => {
                const { filmDeliveryAttempt } = await import("@/workbench/film-delivery")
                return filmDeliveryAttempt(location.directory, run, spec, authorizeFile, signal).prepare(sources, path => authorizeFile(path, "edit"))
              } : undefined,
              canvasAdmission: visual ? yield* CanvasLaunchAdmission : undefined,
              callMedia: visual ? yield* makeWorkflowMediaTool(context).pipe(Effect.provide(mediaServices)) : undefined,
              verifyMedia: visual ? async ref => {
                const { registerWorkflowMedia } = await import("@/workbench/media")
                return registerWorkflowMedia(location.directory, ref, authorizeFile)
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
                        ...(childContext.extra?.dynamicWorkflowFilmDelivery === true && { filmDelivery: true }),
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
                    const missingEditorActions = childContext.extra?.dynamicWorkflowFilmDelivery === true &&
                      !(yield* Effect.promise(async () => {
                        const { usedJianyingEditor } = await import("@/workbench/film-delivery")
                        return usedJianyingEditor(transcript.flatMap(message => message.type === "assistant"
                          ? message.content.filter(part => part.type === "tool") : []))
                      }))
                    const child = yield* sessions.get(SessionSchema.ID.make(result.taskID))
                    const tokens = child?.tokens
                    return {
                      title: task.description,
                      metadata: { sessionId: result.taskID, worktree: result.worktree },
                      output: result.output,
                      structured: last?.type === "assistant" ? last.structured : undefined,
                      structuredExpected: !!childContext.extra?.dynamicWorkflowSchema,
                      error: (last?.type === "assistant" ? last.error?.message : undefined) ??
                        (missingEditorActions ? "Missing Jianying desktop evidence in this node: inspect or capture the editor, edit it, then observe the resulting window." : undefined),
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
                const metadata = {
                  taskNotification: true,
                  workflowNotification: true,
                  origin: { kind: "task-notification" },
                  ...(run.canvas ? { canvasDelivery: {
                    runId: run.runId, title: run.canvas.title || run.workflowName, directory: location.directory,
                  } } : {}),
                }
                bridge.fork(
                  Effect.gen(function* () {
                    const { archiveWorkflowOutputs } = yield* Effect.promise(() => import("@/workbench/output-archive"))
                    const archive = yield* Effect.tryPromise(() => archiveWorkflowOutputs(global.data, location.directory, run, authorizeFile))
                      .pipe(Effect.catch(error => Effect.succeed({ status: "failed" as const, directory: "", count: 0, errors: [String(error)] })))
                    if (archive) {
                      run.archive = archive
                      const { writeDynamicWorkflowRun } = yield* Effect.promise(() => import("@/dynamic-workflow/persistence"))
                      yield* Effect.tryPromise(() => writeDynamicWorkflowRun(location.directory, run))
                        .pipe(Effect.catch(error => Effect.logError("Failed to persist output archive status", error)))
                      yield* events.publish(FileSystemWatcher.Event.Updated, { file: path.join(location.directory, ".stodex", "workflow-runs", run.runId, "state.json"), event: "change" })
                      if (archive.directory) yield* events.publish(FileSystemWatcher.Event.Updated, { file: path.join(archive.directory, ".stodex", "workspace", "items"), event: "change" }, {
                        location: { directory: AbsolutePath.make(archive.directory) },
                      })
                    }
                    return yield* SessionInput.admit(database.db, events, {
                    // The progress bridge deduplicates terminal events. A resumed run can finish in the same state again.
                    id: SessionMessage.ID.make(`msg_workflow_notification_${run.runId}_${SessionMessage.ID.create()}`),
                    sessionID: conversationID,
                    prompt: Prompt.make({
                      text: message + (archive ? `\n资料空间归档结果：${JSON.stringify(archive)}` : ""),
                      system: "Write a delivery report for this background Workflow in the conversation's language: completed work, actual deliverables and usage when provided, supplied verification results, and remaining limitations or failures. Do not merely acknowledge the status. Clearly identify missing evidence. Do not poll, restart, or dispatch work. After reporting, return to idle.",
                    }),
                    delivery: "queue",
                    metadata,
                    provenance: metadata,
                  })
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
                  const askOnMissingWorkflowRule =
                    request.permission === "workflow.start" &&
                    context.subagentPolicy?.interactive === true &&
                    parent.metadata?.permissionMode !== "bypassPermissions" &&
                    ![...inherited, ...definitionRules.filter((rule) => rule.action === "workflow.start")].some(
                      (rule) =>
                        Wildcard.match(request.permission, rule.action) &&
                        request.patterns.some((resource) => Wildcard.match(resource, rule.resource)),
                    )
                  yield* permission
                    .assert({
                      sessionID: context.sessionID,
                      agent: context.agent,
                      action: request.permission,
                      resources: request.patterns,
                      save: request.always,
                      metadata: askOnMissingWorkflowRule ? { ...request.metadata, askOnMissingWorkflowRule: true } : request.metadata,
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
        description: "Execute a whole reusable canvas workflow in this conversation. For a request to create AND execute, pass create:{title,description,data}, args and a new requestID in one call. Create the graph with every requested production step connected to an output, bind user-varying input (e.g. story) to start fields, and leave production to its nodes. For an existing graph pass id, expectedRevision, mode, args and requestID. Reuse the same requestID and inputs for retries after an uncertain response. Use a fresh ID for an intentional new run. Creating a draft requires edit permission and execution uses the normal workflow launch approval. The response identifies the saved graph, revision and actual run for canvas_workflow_status and canvas_workflow_result." + " " + canvasConfigurationHelp,
        searchHint: "launch run execute canvas workflow draft published",
        shouldDefer: true,
        input: Schema.Struct({
          create: Schema.optional(Schema.Struct(CanvasFields)),
          id: Schema.optional(Workbench.ID),
          expectedRevision: Schema.optional(Schema.String),
          mode: Schema.optional(Schema.Literals(["draft", "published"])),
          requestID: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
          args: Schema.Json,
        }),
        output: Schema.Struct({ id: Workbench.ID, revision: Schema.String, runId: Schema.String, message: Schema.String,
          metadata: Schema.Struct({ sessionTurnBoundary: Schema.Boolean }) }),
        execute: (params, context) => Effect.gen(function* () {
          if (params.create ? (params.id || params.expectedRevision || params.mode === "published" || !params.requestID) :
            (!params.id || !params.expectedRevision || !params.mode))
            return yield* new Tool.Failure({ message: "Supply create, args and requestID for a new draft; for an existing workflow supply id, expectedRevision, mode and args." })
          const failure = (error: unknown) => error instanceof Tool.Failure ? error : new Tool.Failure({ message: error instanceof Error ? error.message : String(error) })
          const directory = yield* Effect.tryPromise({ try: () => sharedWorkbench(global.data, location.directory), catch: failure })
          const folder = path.join(directory, ".stodex", "workspace", "items")
          const authorize = (action: "edit" | "read", id: string) => permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action,
            resources: [path.join(folder, `${id}.json`)],
            save: [path.join(folder, "*")],
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          }).pipe(Effect.mapError(failure))
          const { prepareCanvasRun } = yield* Effect.promise(() => import("@/workbench/runs"))
          const { canvasLaunch, saveLaunchDraft } = yield* Effect.promise(() => import("@/workbench/canvas-launch"))
          const payload = { create: params.create, id: params.id, expectedRevision: params.expectedRevision, mode: params.mode ?? "draft", args: params.args }
          const result = yield* canvasLaunch({
            directory, sessionID: context.sessionID, requestID: params.requestID ?? JSON.stringify([context.assistantMessageID, context.toolCallID]),
            payload, authorize: (id) => authorize("read", id),
            start: (intent) => Effect.gen(function* () {
              const create = params.create
              if (create) {
                const { checkCanvasWorkflow } = yield* Effect.promise(() => import("@/workbench/workflow"))
                yield* checkCanvasModels(create.data, context, catalog, sessions)
                yield* Effect.tryPromise({ try: () => checkCanvasWorkflow(create), catch: failure })
                yield* authorize("edit", intent.itemID)
                const owner = yield* workbenchConversation(context.sessionID, location.directory)
                yield* Effect.tryPromise({ try: () => saveLaunchDraft(directory, owner, create, intent), catch: failure })
                yield* events.publish(FileSystemWatcher.Event.Updated, { file: path.join(folder, intent.itemID + ".json"), event: "add" }, {
                  location: { directory: AbsolutePath.make(directory) },
                })
              }
              const launch = yield* Effect.tryPromise({
                try: () => prepareCanvasRun(directory, { ...payload, id: intent.itemID, expectedRevision: intent.revision }),
                catch: failure,
              })
              if (!create) {
                const { canvasRunGraph } = yield* Effect.promise(() => import("@/workbench/workflow"))
                const graph = canvasRunGraph(launch.script)
                if (graph) yield* checkCanvasModels(graph, context, catalog, sessions)
              }
              const result = yield* definition.execute(launch, context).pipe(
                Effect.provideService(VisualWorkflowLaunch, true), Effect.provideService(CanvasLaunchAdmission, intent))
              if (typeof result.metadata.runId !== "string") return yield* new Tool.Failure({ message: result.output })
              return { runId: result.metadata.runId }
            }).pipe(Effect.mapError(failure)),
          }).pipe(Effect.mapError(failure))
          return { ...result, metadata: { sessionTurnBoundary: true }, message:
            "Canvas workflow admitted. Its nodes now own execution. The terminal result will be delivered to this conversation. Use status when the user asks for progress." }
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
