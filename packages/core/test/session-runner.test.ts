import { GoalTool } from "@stodex-ai/core/tool/goal"
import { afterAll, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import {
  LLMClient,
  LLMError,
  LLMEvent,
  LLMResponse,
  Message,
  Model,
  ToolFailure,
  ProviderInternalReason,
  TransportReason,
  InvalidRequestReason,
  InvalidProviderOutputReason,
  type LLMClientShape,
  type LLMRequest,
} from "@stodex-ai/llm"
import * as OpenAIChat from "@stodex-ai/llm/protocols/openai-chat"
import * as AnthropicMessages from "@stodex-ai/llm/protocols/anthropic-messages"
import { SessionStatusEvent } from "@stodex-ai/schema/session-status-event"
import { permissionModeSystemPrompt } from "@stodex-ai/schema/permission-mode-prompt"
import { protocol } from "@stodex-ai/llm/protocols/openai-responses"
import { Database } from "@stodex-ai/core/database/database"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { EventTable } from "@stodex-ai/core/event/sql"
import { Project } from "@stodex-ai/core/project"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { QuestionV2 } from "@stodex-ai/core/question"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Snapshot } from "@stodex-ai/core/snapshot"
import { ContextSnapshotDecodeError } from "@stodex-ai/core/session/error"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionInput } from "@stodex-ai/core/session/input"
import { SessionAgentTask } from "@stodex-ai/core/session/agent-task"
import { TaskNotification } from "@stodex-ai/core/session/task-notification"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionExecutionLocal } from "@stodex-ai/core/session/execution/local"
import { SessionRunCoordinator } from "@stodex-ai/core/session/run-coordinator"
import { SessionRecovery } from "@stodex-ai/core/session/recovery"
import { SessionFork } from "@stodex-ai/core/session/fork"
import { SessionRunner } from "@stodex-ai/core/session/runner"
import * as SessionRunnerLLM from "@stodex-ai/core/session/runner/llm"
import { SessionRunnerModel } from "@stodex-ai/core/session/runner/model"
import { SessionMemoryPrompt } from "@stodex-ai/core/session/runner/session-memory-prompt"
import { toLLMMessages } from "@stodex-ai/core/session/runner/to-llm-message"
import { Token } from "@stodex-ai/core/util/token"
import { estimateRequestTokens } from "@stodex-ai/core/session/request-token-estimate"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { ApplicationTools } from "@stodex-ai/core/tool/application-tools"
import { Tools } from "@stodex-ai/core/tool/tools"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Config } from "@stodex-ai/core/config"
import { ConfigCompaction } from "@stodex-ai/core/config/compaction"
import { SessionCompaction } from "@stodex-ai/core/session/compaction"
import { CompactionToolOutput } from "@stodex-ai/core/session/compaction-tool-output"
import { Hook } from "@stodex-ai/core/hook"
import { Watcher } from "@stodex-ai/core/filesystem/watcher"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { InstructionContext } from "@stodex-ai/core/instruction-context"
import { MemoryPaths } from "@stodex-ai/core/memory/paths"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Tool } from "@stodex-ai/core/tool/tool"
import { TaskTool } from "@stodex-ai/core/tool/task"
import { TaskOutputTool } from "@stodex-ai/core/tool/task-output"
import { SendMessageTool } from "@stodex-ai/core/tool/send-message"
import { ToolSearchTool } from "@stodex-ai/core/tool/tool-search"
import {
  SessionContextEpochTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
} from "@stodex-ai/core/session/sql"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionLiveMessage } from "@stodex-ai/core/session/live-message"
import { createLLMEventPublisher } from "@stodex-ai/core/session/runner/publish-llm-event"
import { SessionGoal } from "@stodex-ai/core/session/goal"
import { SessionTodo } from "@stodex-ai/core/session/todo"
import { TaskStore } from "@stodex-ai/core/task-store"
import { SessionTranscript } from "@stodex-ai/core/session/transcript"
import { SystemContext } from "@stodex-ai/core/system-context"
import { SystemContextBuiltIns } from "@stodex-ai/core/system-context/builtins"
import { SystemContextRegistry } from "@stodex-ai/core/system-context/registry"
import { SkillV2 } from "@stodex-ai/core/skill"
import { SkillGuidance } from "@stodex-ai/core/skill/guidance"
import { ReferenceGuidance } from "@stodex-ai/core/reference/guidance"
import { ModelV2 } from "@stodex-ai/core/model"
import { Catalog } from "@stodex-ai/core/catalog"
import { Location } from "@stodex-ai/core/location"
import { MCPInstructions } from "@stodex-ai/core/mcp-instructions"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionPlugin } from "@stodex-ai/core/plugin/session"
import { TeamStore } from "@stodex-ai/core/team-store"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect"
import { and, asc, eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool } from "./lib/tool"

const requests: LLMRequest[] = []
const countedRequests: LLMRequest[] = []
let nativeInputCount: number | undefined
type LLMStreamOptions = Parameters<LLMClientShape["stream"]>[1]
let response: LLMEvent[] = []
let responses: LLMEvent[][] | undefined
let routedResponses: Map<LLMRequest["querySource"], LLMEvent[][]> | undefined
let routedResponseStreams: Map<LLMRequest["querySource"], Stream.Stream<LLMEvent, LLMError>[]> | undefined
let responseStream: Stream.Stream<LLMEvent, LLMError> | undefined
let responseStreams: Stream.Stream<LLMEvent, LLMError>[] | undefined
let streamGate: Deferred.Deferred<void> | undefined
let streamStarted: Deferred.Deferred<void> | undefined
let streamGateQuerySource: LLMRequest["querySource"] | undefined
let streamFailure: LLMError | undefined
let generatedResponse: LLMEvent[] = []
let generateGate: Deferred.Deferred<void> | undefined
let generateStarted: Deferred.Deferred<void> | undefined
let generateFinished: Deferred.Deferred<void> | undefined
let compileRequests = false
let emitRetryNotice = false
let capacityRetryNotices = 0
let toolExecutionGate: Deferred.Deferred<void> | undefined
let toolExecutionsStarted: Deferred.Deferred<void> | undefined
let toolExecutionsReady = 5
let activeToolExecutions = 0
let maxActiveToolExecutions = 0
let autoMemoryEnabled = false
let autoDreamEnabled = false
const testDirectory = await tmpdir()
afterAll(() => testDirectory[Symbol.asyncDispose]())
const testGlobalConfig = path.join(testDirectory.path, "config")
const autoMemoryBaseDirectory = path.join(testDirectory.path, "memory")
let autoMemoryDirectory = autoMemoryBaseDirectory
let autoMemorySequence = 0
const testGlobal = Global.layerWith({ config: testGlobalConfig, data: path.join(testGlobalConfig, "data") })
const client = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    countInputTokens: request => Effect.sync(() => {
      countedRequests.push(request)
      return nativeInputCount
    }),
    stream: ((request: LLMRequest, options?: LLMStreamOptions) => {
      const compile = compileRequests
      if (!compile) requests.push(request)
      const events = (() => {
        const routedStream = routedResponseStreams?.get(request.querySource)?.shift()
        if (routedStream) return routedStream
        const routed = routedResponses?.get(request.querySource)?.shift()
        if (routed) return Stream.fromIterable(routed)
        if (responseStreams) return responseStreams.shift() ?? Stream.empty
        if (responseStream) {
          const stream = responseStream
          responseStream = undefined
          return stream
        }
        return streamFailure
          ? Stream.fail(streamFailure)
          : Stream.fromIterable(responses === undefined ? response : (responses.shift() ?? []))
      })()
      const notices = emitRetryNotice ? 1 : capacityRetryNotices
      const prepared = compile
        ? LLMClient.prepare(request).pipe(
            Effect.tap(() => Effect.sync(() => requests.push(request))),
            Effect.as(events),
          )
        : Effect.succeed(events)
      const withRetryNotice: Effect.Effect<typeof events, LLMError> =
        notices > 0 && options?.onRetry
          ? Effect.forEach(
              Array.from({ length: notices }, (_, index) => index + 1),
              (attempt) =>
                options.onRetry!({
                  attempt,
                  maxRetries: 2,
                  delayMs: 0,
                  error: new LLMError({
                    module: "test",
                    method: "stream",
                    reason: new ProviderInternalReason({ message: "temporary provider failure", status: 529 }),
                  }),
                }),
              { discard: true },
            ).pipe(Effect.andThen(prepared))
          : prepared
      emitRetryNotice = false
      capacityRetryNotices = 0
      if (!streamGate || (streamGateQuerySource !== undefined && request.querySource !== streamGateQuerySource))
        return Stream.unwrap(withRetryNotice)
      return Stream.unwrap(
        (streamStarted ? Deferred.succeed(streamStarted, undefined) : Effect.void).pipe(
          Effect.andThen(Deferred.await(streamGate)),
          Effect.andThen(withRetryNotice),
        ),
      )
    }) as unknown as LLMClientShape["stream"],
    generate: (request) =>
      Effect.gen(function* () {
        requests.push(request)
        if (generateStarted) yield* Deferred.succeed(generateStarted, undefined)
        if (generateGate) yield* Deferred.await(generateGate)
        const generated = LLMResponse.fromEvents(generatedResponse)
        if (!generated) throw new Error("Generated response did not finish")
        return generated
      }).pipe(Effect.ensuring(generateFinished ? Deferred.succeed(generateFinished, undefined) : Effect.void)),
  }),
)
const model = Model.make({ id: "fake-model", provider: "fake", route: OpenAIChat.route })
const replacementModel = Model.make({ id: "replacement", provider: "fake", route: OpenAIChat.route })
const promptHookModel = Model.make({ id: "small-fast", provider: "fake", route: OpenAIChat.route })
const compactModel = Model.make({
  id: "compact",
  provider: "fake",
  route: OpenAIChat.route.with({ limits: { context: 4_000, output: 50 } }),
})
const recoveryModel = Model.make({
  id: "recovery",
  provider: "fake",
  route: OpenAIChat.route.with({ limits: { context: 20_000, output: 1_000 } }),
})
const deferredModel = Model.make({ id: "claude-sonnet-4-5", provider: "anthropic", route: AnthropicMessages.route })
const modelIdentity = (value: Model) => `You are powered by the model ${value.provider}/${value.id}.`
const authorizations: Tool.Context[] = []
const executions: string[] = []
const permissionRequestRuns = new Map<
  string,
  (request: PermissionV2.Request) => Effect.Effect<PermissionV2.ToolPermissionRequestDecision | undefined>
>()
const permissionRequestDecisions: PermissionV2.ToolPermissionRequestDecision[] = []
const permissionService = PermissionV2.Service.of({
  assert: (input) => {
    if (input.source?.type !== "tool") return Effect.die("unused")
    const run = permissionRequestRuns.get(input.source.callID)
    if (!run) return Effect.die("unused")
    return run({
      id: input.id ?? PermissionV2.ID.create(),
      sessionID: input.sessionID,
      action: input.action,
      resources: input.resources,
      save: input.save,
      metadata: input.metadata,
      source: input.source,
    }).pipe(
      Effect.tap((decision) => (decision ? Effect.sync(() => permissionRequestDecisions.push(decision)) : Effect.void)),
      Effect.asVoid,
    )
  },
  ask: () => Effect.die("unused"),
  reply: () => Effect.die("unused"),
  registerToolCall: () => Effect.void,
  setToolPermissionRequestHook: (input) => Effect.sync(() => permissionRequestRuns.set(input.callID, input.run)),
  clearToolCall: (_sessionID, callID) => Effect.sync(() => permissionRequestRuns.delete(callID)),
  get: () => Effect.die("unused"),
  forSession: () => Effect.die("unused"),
  list: () => Effect.die("unused"),
})
const permission = Layer.succeed(PermissionV2.Service, permissionService)
const echo = Layer.effectDiscard(
  ToolRegistry.Service.use((registry) =>
    registry.register({
      echo: Tool.make({
        description: "Echo text",
        input: Schema.Struct({ text: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
        execute: ({ text }, context) =>
          Effect.gen(function* () {
            authorizations.push(context)
            executions.push(text)
            activeToolExecutions++
            maxActiveToolExecutions = Math.max(maxActiveToolExecutions, activeToolExecutions)
            if (activeToolExecutions === toolExecutionsReady && toolExecutionsStarted) {
              yield* Deferred.succeed(toolExecutionsStarted, undefined)
            }
            if (toolExecutionGate) yield* Deferred.await(toolExecutionGate)
            return { text }
          }).pipe(Effect.ensuring(Effect.sync(() => activeToolExecutions--))),
      }),
      defect: Tool.make({
        description: "Fail unexpectedly",
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        execute: () => Effect.die("unexpected tool defect"),
      }),
    }),
  ),
)
const echoNode = makeLocationNode({ name: "test/session-runner-tools", layer: echo, deps: [ToolRegistry.node] })
let modelResolveHook = Effect.void
let currentModel = model
let modelTurnCost = 0
const baseInstructions: string[] = []
const promptHookModelConfigurations: Array<string | undefined> = []
const models = SessionRunnerModel.layerWith(
  (session) => modelResolveHook.pipe(Effect.as(session.model?.id === "replacement" ? replacementModel : currentModel)),
  (_session, configured) =>
    Effect.sync(() => {
      promptHookModelConfigurations.push(configured)
      return promptHookModel
    }),
  () => baseInstructions,
  () => Effect.succeed(modelTurnCost),
)
const systemContextKey = SystemContext.Key.make("test/context")
let systemBaseline = "Initial context"
let systemRemoved = false
let systemUnavailable = false
let systemLoadHook = Effect.void
const skillBaselines = new Map<AgentV2.ID, string>()
const skillGuidancePermissions: PermissionV2.Ruleset[] = []
const systemContext = Layer.effectDiscard(
  SystemContextRegistry.Service.pipe(
    Effect.flatMap((registry) =>
      registry.register({
        key: systemContextKey,
        load: Effect.sync(() =>
          SystemContext.combine(
            systemRemoved
              ? []
              : [
                  SystemContext.make({
                    key: systemContextKey,
                    codec: Schema.toCodecJson(Schema.String),
                    load: systemLoadHook.pipe(
                      Effect.andThen(
                        Effect.sync(() => (systemUnavailable ? SystemContext.unavailable : systemBaseline)),
                      ),
                    ),
                    baseline: String,
                    update: (_previous, current) => current,
                    removed: () => "System context source removed: test/context",
                  }),
                ],
          ),
        ),
      }),
    ),
  ),
).pipe(Layer.provideMerge(AppNodeBuilder.build(SystemContextRegistry.node)))
const skillGuidance = Layer.mock(SkillGuidance.Service, {
  load: (agent, permissions) =>
    Effect.sync(() => {
      skillGuidancePermissions.push(permissions)
      return skillBaselines.has(agent.id)
        ? SystemContext.make({
            key: SystemContext.Key.make("test/skill-guidance"),
            codec: Schema.toCodecJson(Schema.String),
            load: Effect.succeed(skillBaselines.get(agent.id)!),
            baseline: String,
            update: (_previous, current) => current,
            removed: () => "Skill guidance removed",
          })
        : SystemContext.empty
    }),
})
const referenceGuidance = Layer.mock(ReferenceGuidance.Service, { load: () => Effect.succeed(SystemContext.empty) })
const availableSkills: SkillV2.Info[] = []
const additionalSkills: SkillV2.Info[] = []
const additionalSkillDirectories: string[][] = []
const skills = Layer.mock(SkillV2.Service, {
  transform: () => Effect.succeed({ dispose: Effect.void }),
  reload: () => Effect.void,
  sources: () => Effect.succeed([]),
  list: () => Effect.succeed(availableSkills),
  listAdditional: (directories) =>
    Effect.sync(() => {
      additionalSkillDirectories.push([...directories])
      return additionalSkills
    }),
})
const config = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () =>
      Effect.succeed([
        new Config.Document({
          type: "document",
          path: path.join(testGlobalConfig, "session-runner-test.json"),
          info: new Config.Info({
            compaction: new ConfigCompaction.Info({
              buffer: 3_000,
              keep: new ConfigCompaction.Keep({ tokens: 1_000 }),
            }),
            autoMemoryEnabled,
            autoMemoryDirectory,
            autoDreamEnabled,
          }),
        }),
      ]),
  }),
)
const hookInputs: Hook.StopInput[] = []
const setupHookInputs: Hook.SetupInput[] = []
const watcherInputs: Array<Parameters<Watcher.Interface["initialize"]>[0]> = []
const watcher = Layer.succeed(Watcher.Service, Watcher.Service.of({
  initialize: (input) => Effect.sync(() => { watcherInputs.push(input) }),
  cwdChanged: () => Effect.void,
}))
const preToolHookInputs: Hook.PreToolUseInput[] = []
const postToolHookInputs: Hook.PostToolUseInput[] = []
const postToolFailureHookInputs: Hook.PostToolUseFailureInput[] = []
const permissionRequestHookInputs: Hook.PermissionRequestInput[] = []
const userPromptSubmitHookInputs: Hook.UserPromptSubmitInput[] = []
const teammateIdleHookInputs: Hook.TeammateIdleInput[] = []
const addedSessionHooks: Hook.SessionHookInput[] = []
const clearedSessionHooks: SessionV2.ID[] = []
let runStopHook = (input: Hook.StopInput): Effect.Effect<Hook.StopResult> =>
  Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, aborted: false })
let runPreCompactHook = (_input: Hook.PreCompactInput): Effect.Effect<Hook.PreCompactResult> =>
  Effect.succeed({ executions: [] })
let runPostCompactHook = (_input: Hook.PostCompactInput): Effect.Effect<Hook.PostCompactResult> =>
  Effect.succeed({ executions: [] })
let runSessionStartHook = (_input: Hook.SessionStartInput): Effect.Effect<Hook.SessionStartResult> =>
  Effect.succeed({ executions: [], additionalContexts: [], watchPaths: [] })
let runPreToolHook = (_input: Hook.PreToolUseInput): Effect.Effect<Hook.PreToolUseResult> =>
  Effect.succeed({
    executions: [],
    blockingErrors: [],
    preventContinuation: false,
    additionalContexts: [],
  })
let runPostToolHook = (_input: Hook.PostToolUseInput): Effect.Effect<Hook.PostToolUseResult> =>
  Effect.succeed({
    executions: [],
    blockingErrors: [],
    preventContinuation: false,
    additionalContexts: [],
  })
let runPostToolFailureHook = (_input: Hook.PostToolUseFailureInput): Effect.Effect<Hook.PostToolUseFailureResult> =>
  Effect.succeed({
    executions: [],
    blockingErrors: [],
    preventContinuation: false,
    additionalContexts: [],
  })
let runPermissionRequestHook = (_input: Hook.PermissionRequestInput): Effect.Effect<Hook.PermissionRequestResult> =>
  Effect.succeed({ executions: [] })
let runUserPromptSubmitHook = (_input: Hook.UserPromptSubmitInput): Effect.Effect<Hook.UserPromptSubmitResult> =>
  Effect.succeed({
    executions: [],
    blockingErrors: [],
    preventContinuation: false,
    additionalContexts: [],
  })
let runTeammateIdleHook = (_input: Hook.TeammateIdleInput): Effect.Effect<Hook.TaskHookResult> =>
  Effect.succeed({ executions: [], blockingErrors: [] })
const hook = Layer.succeed(
  Hook.Service,
  Hook.Service.of({
    hasStop: true,
    preToolUse: (input) => {
      preToolHookInputs.push(input)
      return runPreToolHook(input)
    },
    postToolUse: (input) => {
      postToolHookInputs.push(input)
      return runPostToolHook(input)
    },
    postToolUseFailure: (input) => {
      postToolFailureHookInputs.push(input)
      return runPostToolFailureHook(input)
    },
    permissionDenied: () => Effect.succeed({ executions: [], retry: false }),
    permissionRequest: (input) => {
      permissionRequestHookInputs.push(input)
      return runPermissionRequestHook(input)
    },
    userPromptSubmit: (input) => {
      userPromptSubmitHookInputs.push(input)
      return runUserPromptSubmitHook(input)
    },
    teammateIdle: (input) => {
      teammateIdleHookInputs.push(input)
      return runTeammateIdleHook(input)
    },
    stop: (input) => {
      hookInputs.push(input)
      return runStopHook(input)
    },
    subagentStop: (input) => {
      hookInputs.push(input)
      return runStopHook(input)
    },
    preCompact: (input) => runPreCompactHook(input),
    postCompact: (input) => runPostCompactHook(input),
    sessionStart: (input) => runSessionStartHook(input),
    setup: (input) => Effect.sync(() => {
      setupHookInputs.push(input)
      return { executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }
    }),
    taskCreated: () => Effect.succeed({ executions: [], blockingErrors: [] }),
    taskCompleted: () => Effect.succeed({ executions: [], blockingErrors: [] }),
    addSession: (input) => Effect.sync(() => addedSessionHooks.push(input)),
    removeSession: () => Effect.void,
    clearSession: (sessionID) => Effect.sync(() => clearedSessionHooks.push(sessionID)),
    register: () => Effect.die("unused"),
    unregister: () => Effect.die("unused"),
    addFunction: () => Effect.die("unused"),
    removeFunction: () => Effect.die("unused"),
  }),
)
const transcript = Layer.succeed(
  SessionTranscript.Service,
  SessionTranscript.Service.of({ path: (id) => Effect.succeed(`/transcripts/${id}.jsonl`) }),
)
let mcpServers: MCPInstructions.Server[] = []
let mcpListCalls = 0
const mcpInstructions = Layer.mock(MCPInstructions.Service, {
  list: () =>
    Effect.sync(() => {
      mcpListCalls++
      return mcpServers
    }),
})
let resumeInterruptedTurn = false
const recovery = Layer.succeed(
  SessionRecovery.Service,
  SessionRecovery.Service.of({ enabled: () => resumeInterruptedTurn }),
)
let snapshotCapture: Effect.Effect<Snapshot.ID | undefined> = Effect.succeed(undefined)
const snapshots = Layer.effect(Snapshot.Service, Snapshot.Service.pipe(
  Effect.map(service => ({ ...service, capture: () => snapshotCapture })),
)).pipe(Layer.provide(Snapshot.noopLayer))
// Match the session's platform-absolute placement, including the drive on Windows.
const runnerDirectory = AbsolutePath.make(path.resolve("/project"))
const runnerLayer = AppNodeBuilder.build(LayerNode.group([SessionRunnerLLM.node, SessionTodo.node, GoalTool.node]), [
  [Watcher.node, watcher],
  [Snapshot.node, snapshots],
  [Global.node, testGlobal],
  [LayerNodePlatform.llmClient, client],
  [SessionRunnerModel.node, models],
  [SystemContextRegistry.node, systemContext],
  [Location.node, Location.boundNode({ directory: runnerDirectory })],
  [SkillV2.node, skills],
  [SkillGuidance.node, skillGuidance],
  [ReferenceGuidance.node, referenceGuidance],
  [PermissionV2.node, permission],
  [Config.node, config],
  [Hook.node, hook],
  [SessionTranscript.node, transcript],
  [MCPInstructions.node, mcpInstructions],
  [SessionRecovery.node, recovery],
])
const taskRunnerLayer = AppNodeBuilder.build(LayerNode.group([SessionRunnerLLM.node, SessionTodo.node, TaskTool.node, SendMessageTool.locationNode]), [
  [Snapshot.node, snapshots],
  [Global.node, testGlobal],
  [LayerNodePlatform.llmClient, client],
  [SessionRunnerModel.node, models],
  [SystemContextRegistry.node, systemContext],
  [Location.node, Location.boundNode({ directory: runnerDirectory })],
  [SkillV2.node, skills],
  [SkillGuidance.node, skillGuidance],
  [ReferenceGuidance.node, referenceGuidance],
  [PermissionV2.node, permission],
  [Config.node, config],
  [Hook.node, hook],
  [SessionTranscript.node, transcript],
  [MCPInstructions.node, mcpInstructions],
  [SessionRecovery.node, recovery],
])
const makeExecution = (runner: typeof runnerLayer) =>
  Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const sessionRunner = yield* SessionRunner.Service
      const coordinator = yield* SessionRunCoordinator.make<SessionV2.ID, SessionRunner.RunError>({
        drain: (sessionID, force) => sessionRunner.run({ sessionID, force }),
      })
      return SessionExecution.Service.of({
        summarize: () => Effect.die("unused"),
        active: coordinator.active,
        compact: sessionRunner.compact,
        shell: () => Effect.die("unused"),
        resume: coordinator.run,
        wait: coordinator.wait,
        wake: coordinator.wake,
        interrupt: coordinator.interrupt,
      })
    }),
  ).pipe(Layer.provide(runner))
const execution = makeExecution(runnerLayer)
const taskExecution = makeExecution(taskRunnerLayer)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      FSUtil.node,
      Global.node,
      TeamStore.node,
      Location.node,
      BackgroundJob.node,
      EventV2.node,
      QuestionV2.node,
      SessionProjector.node,
      SessionStore.node,
      SessionGoal.node,
      ApplicationTools.node,
      AgentV2.node,
      Hook.node,
      ToolRegistry.node,
      ToolRegistry.toolsNode,
      ToolOutputStore.node,
      echoNode,
      GoalTool.node,
      SessionRunnerModel.node,
      SystemContextRegistry.node,
      SkillV2.node,
      SkillGuidance.node,
      ReferenceGuidance.node,
      Config.node,
      Snapshot.node,
      SessionRunnerLLM.node,
      SessionTodo.node,
      SessionPlugin.node,
      SessionExecution.node,
      SessionV2.node,
      LocationServiceMap.node,
    ]),
    [
      [LayerNodePlatform.llmClient, client],
      [PermissionV2.node, permission],
      [SessionRunnerModel.node, models],
      [SystemContextRegistry.node, systemContext],
      [SystemContextBuiltIns.node, Layer.empty],
      [Location.node, Location.boundNode({ directory: runnerDirectory })],
      [SkillV2.node, skills],
      [SkillGuidance.node, skillGuidance],
      [ReferenceGuidance.node, referenceGuidance],
      [Snapshot.node, snapshots],
      [Global.node, testGlobal],
      [SessionExecution.node, execution],
      [Watcher.node, watcher],
      [Config.node, config],
      [Hook.node, hook],
      [SessionTranscript.node, transcript],
      [MCPInstructions.node, mcpInstructions],
      [SessionRecovery.node, recovery],
    ],
  ),
)
const taskIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      FSUtil.node,
      Global.node,
      Location.node,
      BackgroundJob.node,
      EventV2.node,
      QuestionV2.node,
      SessionProjector.node,
      SessionStore.node,
      SessionGoal.node,
      ApplicationTools.node,
      AgentV2.node,
      Hook.node,
      ToolRegistry.node,
      ToolRegistry.toolsNode,
      TaskTool.node,
      SendMessageTool.locationNode,
      echoNode,
      SessionRunnerModel.node,
      SystemContextRegistry.node,
      SkillV2.node,
      SkillGuidance.node,
      ReferenceGuidance.node,
      Config.node,
      Snapshot.node,
      SessionRunnerLLM.node,
      SessionTodo.node,
      SessionPlugin.node,
      SessionExecution.node,
      SessionV2.node,
      LocationServiceMap.node,
    ]),
    [
      [LayerNodePlatform.llmClient, client],
      [PermissionV2.node, permission],
      [SessionRunnerModel.node, models],
      [SystemContextRegistry.node, systemContext],
      [SystemContextBuiltIns.node, Layer.empty],
      [Location.node, Location.boundNode({ directory: runnerDirectory })],
      [SkillV2.node, skills],
      [SkillGuidance.node, skillGuidance],
      [ReferenceGuidance.node, referenceGuidance],
      [Snapshot.node, snapshots],
      [Global.node, testGlobal],
      [SessionExecution.node, taskExecution],
      [Config.node, config],
      [Hook.node, hook],
      [SessionTranscript.node, transcript],
      [MCPInstructions.node, mcpInstructions],
      [SessionRecovery.node, recovery],
    ],
  ),
)
const taskAcceptanceIt = testEffect(AppNodeBuilder.build(LayerNode.group([
  Database.node, FSUtil.node, Global.node, BackgroundJob.node, EventV2.node, TaskStore.node,
  SessionProjector.node, SessionStore.node, SessionGoal.node, SessionV2.node,
  SessionExecutionLocal.node, LocationServiceMap.node,
]), [
  [LayerNodePlatform.llmClient, client],
  [SessionRunnerModel.node, models],
  [SystemContextRegistry.node, systemContext],
  [SystemContextBuiltIns.node, Layer.empty],
  [Location.node, Location.boundNode({ directory: AbsolutePath.make(path.resolve("/project")) })],
  [SkillV2.node, skills], [SkillGuidance.node, skillGuidance], [ReferenceGuidance.node, referenceGuidance],
  [Snapshot.node, snapshots], [Global.node, testGlobal],
  [SessionExecution.node, SessionExecutionLocal.node],
  [Config.node, config], [Hook.node, hook], [SessionTranscript.node, transcript],
  [MCPInstructions.node, mcpInstructions], [SessionRecovery.node, recovery],
]))
const sessionID = SessionV2.ID.make("ses_runner_test")
const otherSessionID = SessionV2.ID.make("ses_runner_other")

const waitForRequestCount = (count: number, remaining = 10_000): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (requests.length >= count) return Effect.void
    if (remaining <= 0) return Effect.die(`Timed out waiting for ${count} provider requests`)
    return Effect.yieldNow.pipe(Effect.andThen(waitForRequestCount(count, remaining - 1)))
  })

const waitForSessionTitle = (
  session: SessionV2.Interface,
  id: SessionV2.ID,
  title: string,
  remaining = 10_000,
): Effect.Effect<void, SessionV2.NotFoundError> =>
  session.get(id).pipe(
    Effect.flatMap((current) => {
      if (current.title === title) return Effect.void
      if (remaining <= 0) return Effect.die(`Timed out waiting for session title ${title}`)
      return Effect.yieldNow.pipe(Effect.andThen(waitForSessionTitle(session, id, title, remaining - 1)))
    }),
  )

const waitForDreamJob = (
  jobs: BackgroundJob.Interface,
  predicate: (job: BackgroundJob.Info) => boolean = () => true,
  remaining = 10_000,
): Effect.Effect<BackgroundJob.Info> =>
  jobs.list().pipe(
    Effect.flatMap((items) => {
      const job = items.find((item) => item.type === "dream" && predicate(item))
      if (job) return Effect.succeed(job)
      if (remaining <= 0) return Effect.die("Timed out waiting for auto-dream background job")
      return Effect.yieldNow.pipe(Effect.andThen(waitForDreamJob(jobs, predicate, remaining - 1)))
    }),
  )

const insertSession = (id: SessionV2.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: runnerDirectory,
        title: "test",
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const registerMemoryWrite = Effect.gen(function* () {
  const registry = yield* ToolRegistry.Service
  const filesystem = yield* FSUtil.Service
  yield* registry.register({
    write: Tool.make({
      description: "Write the isolated memory fixture",
      input: Schema.Struct({ path: Schema.String, content: Schema.String }),
      output: Schema.Struct({ path: Schema.String }),
      execute: (input) =>
        filesystem.writeWithDirs(input.path, input.content).pipe(Effect.orDie, Effect.as({ path: input.path })),
    }),
  })
})

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const global = yield* Global.Service
  const goals = yield* SessionGoal.Service
  yield* goals.command(sessionID, { arguments: "clear" })
  autoMemoryDirectory = path.join(autoMemoryBaseDirectory, String(++autoMemorySequence))
  yield* (yield* FSUtil.Service)
    .writeWithDirs(
      path.join(global.config, "projects", "-project", sessionID, "session-memory", "summary.md"),
      SessionMemoryPrompt.DEFAULT_TEMPLATE,
    )
    .pipe(Effect.orDie)
  response = []
  snapshotCapture = Effect.succeed(undefined)
  requests.length = 0
  countedRequests.length = 0
  nativeInputCount = undefined
  systemBaseline = "Initial context"
  systemRemoved = false
  systemUnavailable = false
  systemLoadHook = Effect.void
  modelResolveHook = Effect.void
  mcpServers = []
  mcpListCalls = 0
  currentModel = model
  modelTurnCost = 0
  baseInstructions.length = 0
  promptHookModelConfigurations.length = 0
  generatedResponse = []
  generateGate = undefined
  generateStarted = undefined
  generateFinished = undefined
  availableSkills.length = 0
  additionalSkills.length = 0
  additionalSkillDirectories.length = 0
  skillBaselines.clear()
  skillGuidancePermissions.length = 0
  responses = undefined
  routedResponses = undefined
  routedResponseStreams = undefined
  streamFailure = undefined
  compileRequests = false
  emitRetryNotice = false
  capacityRetryNotices = 0
  responseStream = undefined
  responseStreams = undefined
  streamGate = undefined
  streamStarted = undefined
  streamGateQuerySource = undefined
  toolExecutionGate = undefined
  toolExecutionsStarted = undefined
  toolExecutionsReady = 5
  activeToolExecutions = 0
  maxActiveToolExecutions = 0
  autoMemoryEnabled = false
  autoDreamEnabled = false
  hookInputs.length = 0
  setupHookInputs.length = 0
  watcherInputs.length = 0
  preToolHookInputs.length = 0
  postToolHookInputs.length = 0
  postToolFailureHookInputs.length = 0
  permissionRequestHookInputs.length = 0
  permissionRequestRuns.clear()
  permissionRequestDecisions.length = 0
  userPromptSubmitHookInputs.length = 0
  teammateIdleHookInputs.length = 0
  addedSessionHooks.length = 0
  clearedSessionHooks.length = 0
  runStopHook = () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, aborted: false })
  runPreCompactHook = () => Effect.succeed({ executions: [] })
  runPostCompactHook = () => Effect.succeed({ executions: [] })
  runSessionStartHook = () => Effect.succeed({ executions: [], additionalContexts: [], watchPaths: [] })
  runPreToolHook = () =>
    Effect.succeed({
      executions: [],
      blockingErrors: [],
      preventContinuation: false,
      additionalContexts: [],
    })
  runPostToolHook = () =>
    Effect.succeed({
      executions: [],
      blockingErrors: [],
      preventContinuation: false,
      additionalContexts: [],
    })
  runPostToolFailureHook = () =>
    Effect.succeed({
      executions: [],
      blockingErrors: [],
      preventContinuation: false,
      additionalContexts: [],
    })
  runPermissionRequestHook = () => Effect.succeed({ executions: [] })
  runUserPromptSubmitHook = () =>
    Effect.succeed({
      executions: [],
      blockingErrors: [],
      preventContinuation: false,
      additionalContexts: [],
    })
  runTeammateIdleHook = () => Effect.succeed({ executions: [], blockingErrors: [] })
  resumeInterruptedTurn = false
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: runnerDirectory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* insertSession(sessionID)
})

const providerUnavailable = () =>
  new LLMError({
    module: "test",
    method: "stream",
    reason: new TransportReason({ message: "Provider unavailable" }),
  })

const seedCompactionHistory = Effect.gen(function* () {
  const events = yield* EventV2.Service
  for (const text of [
    "Discarded earlier investigation. ".repeat(1_000),
    ...Array.from({ length: 5 }, (_, index) => `Recent checkpoint ${index}: ${"retained detail ".repeat(700)}`),
  ])
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID,
      messageID: SessionMessage.ID.create(),
      timestamp: yield* DateTime.now,
      text,
      metadata: { modelVisible: true },
    })
})

const setupTaskNotification = Effect.gen(function* () {
  yield* setup
  const database = yield* Database.Service
  const locations = yield* LocationServiceMap.Service
  const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
  yield* database.db.update(SessionTable).set({ directory: location.directory })
    .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
  const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
  yield* agents.transform((draft) => draft.update(AgentV2.ID.make("general"), (agent) => { agent.mode = "subagent" }))
})

const setupOverflowRecovery = Effect.gen(function* () {
  yield* setup
  const session = yield* SessionV2.Service
  response = fragmentFixture("text", "text-earlier", ["Earlier answer"]).completeEvents
  yield* session.prompt({
    sessionID,
    prompt: Prompt.make({ text: "Earlier question ".repeat(700) }),
    resume: false,
  })
  yield* session.resume(sessionID)
  currentModel = recoveryModel
  requests.length = 0
  return session
})

const messageTexts = (request: LLMRequest, role: "user" | "system") =>
  request.messages.flatMap((message) =>
    message.role === role ? message.content.flatMap((content) => (content.type === "text" ? [content.text] : [])) : [],
  )
const userTexts = (request: LLMRequest) => messageTexts(request, "user")
const systemTexts = (request: LLMRequest) => messageTexts(request, "system")

const replaySessionProjection = (id: SessionV2.ID, replaceSession = false) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const recorded = yield* db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, id))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)

    yield* events.remove(id)
    yield* db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, id)).run().pipe(Effect.orDie)
    yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, id)).run().pipe(Effect.orDie)
    if (replaceSession) yield* db.delete(SessionTable).where(eq(SessionTable.id, id)).run().pipe(Effect.orDie)
    yield* events.replayAll(
      recorded.map((event) => ({
        id: event.id,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      })),
    )
  })

type FragmentKind = "text" | "reasoning" | "tool input"

type FragmentFixture = {
  readonly delta: EventV2.Definition
  readonly completeEvents: LLMEvent[]
  readonly partialEvents: LLMEvent[]
  readonly expectedAssistant: unknown
  readonly expectedContent: unknown
}

const fragmentKinds: readonly FragmentKind[] = ["text", "reasoning", "tool input"]

const fragmentID = (kind: FragmentKind, suffix: string) => `${kind === "tool input" ? "call" : kind}-${suffix}`

const fragmentFixture = (kind: FragmentKind, id: string, chunks: readonly string[]): FragmentFixture => {
  const text = chunks.join("")
  switch (kind) {
    case "text": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        ...chunks.map((text) => LLMEvent.textDelta({ id, text })),
      ]
      const expectedContent = { type: "text", id, text }
      return {
        delta: SessionEvent.Text.Delta,
        partialEvents,
        completeEvents: [
          ...partialEvents,
          LLMEvent.textEnd({ id }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        expectedAssistant: { type: "assistant", finish: "stop", content: [expectedContent] },
        expectedContent,
      }
    }
    case "reasoning": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id }),
        ...chunks.map((text) => LLMEvent.reasoningDelta({ id, text })),
      ]
      const expectedContent = { type: "reasoning", id, text }
      return {
        delta: SessionEvent.Reasoning.Delta,
        partialEvents,
        completeEvents: [
          ...partialEvents,
          LLMEvent.reasoningEnd({ id }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        expectedAssistant: { type: "assistant", finish: "stop", content: [expectedContent] },
        expectedContent,
      }
    }
    case "tool input": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id, name: "echo" }),
        ...chunks.map((text) => LLMEvent.toolInputDelta({ id, name: "echo", text })),
      ]
      const expectedContent = { type: "tool", id, state: { status: "pending", input: text } }
      return {
        delta: SessionEvent.Tool.Input.Delta,
        partialEvents,
        completeEvents: [...partialEvents, LLMEvent.toolInputEnd({ id, name: "echo" })],
        expectedAssistant: { type: "assistant", content: [expectedContent] },
        expectedContent,
      }
    }
  }
}

const verifyEphemeralDeltas = (kind: FragmentKind) =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const prompt = `Stream ${kind}`
    const chunks = Array.from({ length: 32 }, (_, index) => `${index},`)
    const fixture = fragmentFixture(kind, fragmentID(kind, "many"), chunks)
    const expectedContext = [{ type: "user", text: prompt }, fixture.expectedAssistant]
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: prompt }), resume: false })
    const events = yield* EventV2.Service
    const live = yield* events.subscribe(fixture.delta).pipe(Stream.take(32), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow
    response = fixture.completeEvents

    yield* session.resume(sessionID)

    const { db } = yield* Database.Service
    const deltas = yield* db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.type, EventV2.versionedType(fixture.delta.type, 1)))
      .all()
      .pipe(Effect.orDie)
    expect(Array.from(yield* Fiber.join(live))).toHaveLength(32)
    expect(deltas).toHaveLength(0)
    expect(yield* session.context(sessionID)).toMatchObject(expectedContext)

    yield* replaySessionProjection(sessionID)

    expect(yield* session.context(sessionID)).toMatchObject(expectedContext)
  })

const verifyPartialFlushOnFailure = (kind: FragmentKind) =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const prompt = `Fail after ${kind}`
    const fixture = fragmentFixture(kind, fragmentID(kind, "partial"), ["Partial"])
    const failure = providerUnavailable()
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: prompt }), resume: false })
    responseStream = Stream.concat(Stream.fromIterable(fixture.partialEvents), Stream.fail(failure))

    expect(yield* session.resume(sessionID).pipe(Effect.flip)).toBe(failure)
    expect(yield* session.context(sessionID)).toMatchObject([
      { type: "user", text: prompt },
      {
        type: "assistant",
        finish: "error",
        error: { type: "unknown", message: "Provider unavailable" },
        content: [
          kind === "tool input"
            ? {
                type: "tool",
                id: fragmentID(kind, "partial"),
                state: { status: "error", error: { message: expect.stringContaining("not executed") } },
              }
            : fixture.expectedContent,
        ],
      },
    ])
  })

const verifyPartialFlushOnInterruption = (kind: FragmentKind) =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const prompt = `Interrupt after ${kind}`
    const fixture = fragmentFixture(kind, fragmentID(kind, "interrupted"), ["Partial"])
    const streamed = yield* Deferred.make<void>()
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: prompt }), resume: false })
    responseStream = Stream.concat(
      Stream.fromIterable(fixture.partialEvents),
      Stream.fromEffect(Deferred.succeed(streamed, undefined)).pipe(Stream.flatMap(() => Stream.never)),
    )

    const runner = yield* SessionRunner.Service
    const fiber = yield* runner.run({ sessionID, force: true }).pipe(Effect.forkChild)
    yield* Deferred.await(streamed)
    yield* Fiber.interrupt(fiber)
    expect(yield* session.context(sessionID)).toMatchObject([
      { type: "user", text: prompt },
      {
        type: "assistant",
        finish: "error",
        error: { type: "unknown", message: "Provider turn interrupted" },
        content: [
          kind === "tool input"
            ? { type: "tool", id: fragmentID(kind, "interrupted"), state: { status: "error" } }
            : fixture.expectedContent,
        ],
      },
    ])
  })

describe("SessionRunnerLLM", () => {
  it.effect("reopened reasoning blocks have independent live offsets, snapshots and durable parts", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const publisher = createLLMEventPublisher(events, {
        sessionID, agent: "build", model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
      })
      const deltas: unknown[] = []
      const unsubscribe = yield* events.listen(event => Effect.sync(() => {
        if (event.type === "session.next.reasoning.delta") deltas.push(event.data)
      }))
      yield* Effect.addFinalizer(() => unsubscribe)
      yield* publisher.publish(LLMEvent.reasoningStart({ id: "r", providerMetadata: { anthropic: { redactedData: "opaque" } } }))
      yield* publisher.publish(LLMEvent.reasoningDelta({ id: "r", text: "first" }))
      yield* publisher.publish(LLMEvent.reasoningEnd({ id: "r", providerMetadata: { anthropic: { signature: "signed" } } }))
      yield* publisher.publish(LLMEvent.textStart({ id: "r:2" }))
      yield* publisher.publish(LLMEvent.textDelta({ id: "r:2", text: "interlude" }))
      yield* publisher.publish(LLMEvent.reasoningStart({ id: "r" }))
      yield* publisher.publish(LLMEvent.reasoningDelta({ id: "r", text: "中😀" }))
      yield* publisher.publish(LLMEvent.reasoningDelta({ id: "r", text: "tail" }))
      const durable = (yield* session.context(sessionID)).findLast(message => message.type === "assistant")!
      const content = [
        { id: "r", type: "reasoning", text: "first", providerMetadata: { anthropic: { redactedData: "opaque", signature: "signed" } } },
        { id: "r:2", type: "text", text: "interlude" },
        { id: "r:3", type: "reasoning", text: "中😀tail" },
      ]
      expect(publisher.snapshot(durable).content).toMatchObject(content)
      expect(deltas).toMatchObject([
        { reasoningID: "r", offset: 0 }, { reasoningID: "r:3", offset: 0 }, { reasoningID: "r:3", offset: 3 },
      ])
      yield* publisher.flush()
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({ content })
    }),
  )
  it.effect("message page rechecks its unfinished durable row when the live owner ends during the read", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const publisher = createLLMEventPublisher(events, {
        sessionID,
        agent: "build",
        model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
      })
      yield* publisher.publish(LLMEvent.textStart({ id: "read-race" }))
      yield* publisher.publish(LLMEvent.textDelta({ id: "read-race", text: "Completed while the page was reading" }))
      const remove = SessionLiveMessage.register(sessionID, () =>
        publisher
          .publish(LLMEvent.textEnd({ id: "read-race" }))
          .pipe(Effect.andThen(Effect.sync(() => remove())), Effect.as(undefined)),
      )
      yield* Effect.addFinalizer(() => Effect.sync(remove))
      expect(yield* session.messages({ sessionID, limit: 1, order: "desc" })).toMatchObject([
        { content: [{ type: "text", text: "Completed while the page was reading" }] },
      ])
      expect(yield* SessionLiveMessage.read(sessionID, publisher.messageID()!)).toBeUndefined()
    }),
  )
  for (const kind of ["text", "reasoning"] as const)
    for (const ending of ["normal", "failure", "interrupt"] as const) {
      it.effect(`live message reads restore ${kind} prefixes and release their owner after ${ending}`, () =>
        Effect.gen(function* () {
          yield* setup
          const session = yield* SessionV2.Service
          const runner = yield* SessionRunner.Service
          const events = yield* EventV2.Service
          const streamed = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const prefix = ["中😀", "e\u0301", "尾"]
          const fixture = fragmentFixture(kind, `${kind}-live-read`, prefix)
          const offsets: unknown[] = []
          const unsubscribe = yield* events.listen((event) =>
            Effect.sync(() => {
              if (
                event.type === fixture.delta.type &&
                event.data !== null &&
                typeof event.data === "object" &&
                "offset" in event.data
              ) offsets.push(event.data.offset)
            }),
          )
          yield* Effect.addFinalizer(() => unsubscribe)
          yield* session.prompt({
            sessionID,
            prompt: Prompt.make({ text: "Stream for live history readers" }),
            resume: false,
          })
          const finished =
            kind === "text"
              ? [
                  LLMEvent.textDelta({ id: `${kind}-live-read`, text: "追加" }),
                  LLMEvent.textEnd({ id: `${kind}-live-read` }),
                ]
              : [
                  LLMEvent.reasoningDelta({ id: `${kind}-live-read`, text: "追加" }),
                  LLMEvent.reasoningEnd({ id: `${kind}-live-read` }),
                ]
          responseStream = Stream.concat(
            Stream.fromIterable(fixture.partialEvents),
            Stream.fromEffect(Deferred.succeed(streamed, undefined).pipe(Effect.andThen(Deferred.await(release)))).pipe(
              Stream.flatMap(() =>
                ending === "failure"
                  ? Stream.fail(providerUnavailable())
                  : Stream.fromIterable([
                      ...finished,
                      LLMEvent.stepFinish({ index: 0, reason: "stop" }),
                      LLMEvent.finish({ reason: "stop" }),
                    ]),
              ),
            ),
          )
          const running = yield* runner.run({ sessionID, force: true }).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(streamed)
          const durable = (yield* session.context(sessionID)).findLast((message) => message.type === "assistant")!
          expect(durable.content).toMatchObject([{ type: kind, text: "" }])
          const providerCalls = requests.length
          const mcpCalls = mcpListCalls
          expect(yield* session.messages({ sessionID, limit: 1, order: "desc" })).toMatchObject([
            { id: durable.id, content: [{ type: kind, text: prefix.join("") }] },
          ])
          expect(yield* session.message({ sessionID, messageID: durable.id })).toMatchObject({
            content: [{ type: kind, text: prefix.join("") }],
          })
          expect(yield* session.message({ sessionID: SessionV2.ID.create(), messageID: durable.id })).toBeUndefined()
          expect(offsets).toEqual([0, 3, 5])
          expect(requests.length).toBe(providerCalls)
          expect(mcpListCalls).toBe(mcpCalls)
          if (ending === "interrupt") yield* Fiber.interrupt(running)
          if (ending !== "interrupt") {
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(running)
          }
          expect(yield* SessionLiveMessage.read(sessionID, durable.id)).toBeUndefined()
          const finalText = prefix.join("") + (ending === "normal" ? "追加" : "")
          expect(yield* session.message({ sessionID, messageID: durable.id })).toMatchObject({
            content: [{ type: kind, text: finalText }],
          })
          expect(yield* session.messages({ sessionID, limit: 1, order: "desc" })).toMatchObject([
            { id: durable.id, content: [{ type: kind, text: finalText }] },
          ])
          expect(requests.length).toBe(providerCalls)
          expect(mcpListCalls).toBe(mcpCalls)
        }),
      )
    }
  for (const titleResponse of ['{"title":""}', '{"title":"hi"}', 'invalid JSON'])
  it.effect(`retries title generation for a task admitted while an opening title is still pending: ${titleResponse}`, () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      yield* session.create({ id, location: { directory: AbsolutePath.make("/project") } })
      generatedResponse = fragmentFixture("text", "pending-empty-title", [titleResponse]).completeEvents
      response = fragmentFixture("text", "pending-title-answer", ["Done"]).completeEvents
      generateGate = yield* Deferred.make<void>()
      generateStarted = yield* Deferred.make<void>()
      generateFinished = yield* Deferred.make<void>()
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "Are you ready?" }), resume: false })
      yield* session.resume(id)
      yield* Deferred.await(generateStarted)
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "Fix resume titles" }), resume: false })
      yield* session.resume(id)
      yield* Deferred.succeed(generateGate, undefined)
      yield* Deferred.await(generateFinished)
      yield* Effect.forEach(Array.from({ length: 500 }), () => Effect.yieldNow, { discard: true })
      expect(requests.filter((request) => request.querySource === "generate_session_title")).toHaveLength(2)
    }),
  )

  for (const manualTitle of ["Start a new conversation", "hi"])
  it.effect(`preserves an explicitly named greeting title and skips command-only title input: ${manualTitle}`, () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      yield* session.create({
        id, title: manualTitle, metadata: { manualTitle },
        location: { directory: AbsolutePath.make("/project") },
      })
      response = fragmentFixture("text", "manual-title-answer", ["Done"]).completeEvents
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "Fix resume titles" }), resume: false })
      yield* session.resume(id)
      expect((yield* session.get(id)).title).toBe(manualTitle)
      const commandID = SessionV2.ID.create()
      const created = yield* session.create({ id: commandID, location: { directory: AbsolutePath.make("/project") } })
      yield* session.prompt({ sessionID: commandID, prompt: Prompt.make({ text: "/exit" }), resume: false })
      yield* session.resume(commandID)
      expect((yield* session.get(commandID)).title).toBe(created.title)
      expect(requests.some((request) => request.querySource === "generate_session_title")).toBe(false)
    }),
  )

  for (const openingTitle of ["Start a friendly conversation", "hi", "你好", "Respond to greeting"])
  it.effect(`replaces a historical greeting title after a later real task: ${openingTitle}`, () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      yield* session.create({ id, title: openingTitle, location: { directory: AbsolutePath.make("/project") } })
      response = fragmentFixture("text", "greeting-answer", ["Hello"]).completeEvents
      for (const text of ["你好", "helo", "i", "hel"]) {
        yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text }), resume: false })
        yield* session.resume(id)
      }
      expect(requests.some((request) => request.querySource === "generate_session_title")).toBe(false)
      generatedResponse = fragmentFixture("text", "real-task-title", ['{"title":"修复搜索结果排版"}']).completeEvents
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "修复搜索结果排版" }), resume: false })
      yield* session.resume(id)
      yield* waitForSessionTitle(session, id, "修复搜索结果排版")
    }),
  )

  it.effect("retries a deferred title using actual history when the next prompt only says continue", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      const created = yield* session.create({ id, location: { directory: AbsolutePath.make("/project") } })
      generatedResponse = fragmentFixture("text", "empty-title", ['{"title":""}']).completeEvents
      generateFinished = yield* Deferred.make<void>()
      response = fragmentFixture("text", "ready-answer", ["Ready"]).completeEvents
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "Fix resume titles" }), resume: false })
      yield* session.resume(id)
      yield* Deferred.await(generateFinished)
      yield* Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })
      expect((yield* session.get(id)).title).toBe(created.title)
      generatedResponse = fragmentFixture("text", "task-title", ['{"title":"Fix resume titles"}']).completeEvents
      yield* session.prompt({ sessionID: id, prompt: Prompt.make({ text: "继续" }), resume: false })
      yield* session.resume(id)
      yield* waitForSessionTitle(session, id, "Fix resume titles")
      const request = requests.filter((request) => request.querySource === "generate_session_title").at(-1)
      expect(userTexts(request!)).toEqual(["Fix resume titles\n\n继续"])
    }),
  )

  it.effect("generates the Claude session title from the first real prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      const created = yield* session.create({
        id,
        location: { directory: AbsolutePath.make("/project") },
      })
      generatedResponse = fragmentFixture("text", "session-title", [
        '{"title":"Fix disappearing agent status"}',
      ]).completeEvents
      response = fragmentFixture("text", "session-answer", ["Done"]).completeEvents

      yield* session.prompt({
        sessionID: id,
        prompt: Prompt.make({ text: "The subagent status disappears while it is still running" }),
        resume: false,
      })
      yield* session.resume(id)
      const request = requests.find((request) => request.querySource === "generate_session_title")
      expect(request).toBeDefined()
      yield* waitForSessionTitle(session, id, "Fix disappearing agent status")

      expect(created.title).toMatch(/^New session - /)
      expect((yield* session.get(id)).title).toBe("Fix disappearing agent status")
      const { db } = yield* Database.Service
      const titleEvents = yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, id))
        .all()
        .pipe(Effect.orDie)
      expect(titleEvents.some((event) => event.type.includes("title.updated"))).toBe(true)
      expect(request?.model).toBe(promptHookModel)
      expect(request?.thinking).toEqual({ type: "disabled" })
      expect(request?.tools).toEqual([])
      expect(request?.responseFormat).toMatchObject({ type: "json" })
      expect(userTexts(request!)).toEqual(["The subagent status disappears while it is still running"])
    }),
  )

  const waitForTaskJob = (
    jobs: BackgroundJob.Interface,
    parentSessionID: SessionV2.ID,
    remaining = 10_000,
  ): Effect.Effect<BackgroundJob.Info> =>
    jobs.list().pipe(
      Effect.flatMap((items) => {
        const job = items.find((item) => item.type === "task" && item.metadata?.parentSessionId === parentSessionID)
        if (job) return Effect.succeed(job)
        if (remaining <= 0) return Effect.die("Timed out waiting for background Agent job")
        return Effect.yieldNow.pipe(Effect.andThen(waitForTaskJob(jobs, parentSessionID, remaining - 1)))
      }),
    )

  it.effect("does not overwrite a user rename that wins the title generation race", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.create()
      yield* session.create({ id, location: { directory: AbsolutePath.make("/project") } })
      generatedResponse = fragmentFixture("text", "late-session-title", [
        '{"title":"Late generated title"}',
      ]).completeEvents
      response = fragmentFixture("text", "rename-race-answer", ["Done"]).completeEvents
      generateGate = yield* Deferred.make<void>()
      generateStarted = yield* Deferred.make<void>()
      generateFinished = yield* Deferred.make<void>()
      const { db } = yield* Database.Service
      yield* session.prompt({
        sessionID: id,
        prompt: Prompt.make({ text: "Generate a title after a user rename" }),
        resume: false,
      })
      yield* session.resume(id)

      yield* Deferred.await(generateStarted)
      yield* db
        .update(SessionTable)
        .set({ title: "User chosen title" })
        .where(eq(SessionTable.id, id))
        .run()
        .pipe(Effect.orDie)
      yield* Deferred.succeed(generateGate, undefined)
      yield* Deferred.await(generateFinished)
      yield* Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })

      expect((yield* session.get(id)).title).toBe("User chosen title")
    }),
  )

  it.effect("applies session request transforms independently on every continuation turn", () =>
    Effect.gen(function* () {
      yield* setup
      const plugin = (yield* SessionPlugin.Service).at({ directory: AbsolutePath.make("/project") })
      const order: string[] = []
      yield* plugin.hook.messages((event) => {
        order.push("messages")
        event.messages.push({ role: "user", content: [{ type: "text", text: "plugin history" }] })
      })
      yield* plugin.hook.system((event) => {
        order.push("system")
        event.system.push("plugin system")
      })
      yield* plugin.hook.params((event) => {
        order.push("params")
        event.temperature = 0.33
        event.maxOutputTokens = 321
        event.options.plugin = true
      })
      yield* plugin.hook.headers((event) => {
        order.push("headers")
        event.headers["x-session-plugin"] = "enabled"
      })
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run two provider turns" }),
        resume: false,
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "plugin-echo", name: "echo", input: { text: "continue" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "plugin-final", ["Done"]).completeEvents,
      ]

      yield* (yield* SessionRunner.Service).run({ sessionID, force: true })

      expect(requests).toHaveLength(2)
      expect(order).toEqual(["messages", "system", "params", "headers", "messages", "system", "params", "headers"])
      for (const request of requests) {
        expect(
          request.messages.filter((message) =>
            message.content.some((part) => part.type === "text" && part.text === "plugin history"),
          ),
        ).toHaveLength(1)
        expect(request.system.some((part) => part.text.includes("plugin system"))).toBe(true)
        expect(request.generation).toMatchObject({ temperature: 0.33, maxTokens: 321 })
        expect(request.providerOptions?.openai?.plugin).toBe(true)
        expect(request.http?.headers?.["x-session-plugin"]).toBe("enabled")
      }
    }),
  )

  it.effect("exposes the latest exact post-transform provider request and releases it with fork state", () =>
    Effect.gen(function* () {
      yield* setup
      const plugin = (yield* SessionPlugin.Service).at({ directory: AbsolutePath.make("/project") })
      yield* plugin.hook.messages((event) => {
        event.messages.push({ role: "user", content: [{ type: "text", text: "context request plugin message" }] })
      })
      yield* plugin.hook.system((event) => {
        event.system.push("context request plugin system")
      })
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Capture the provider request" }),
        resume: false,
      })
      response = fragmentFixture("text", "context-request-final", ["Done"]).completeEvents

      const runner = yield* SessionRunner.Service
      yield* runner.run({ sessionID, force: true })

      const view = yield* runner.contextRequest(sessionID)
      expect(view?.model).toMatchObject({ providerID: "fake", modelID: "fake-model" })
      expect(view?.system.some((part) => part.includes("context request plugin system"))).toBeTrue()
      expect(
        view?.messages.some((message) =>
          message.content.some((part) => part.type === "text" && part.text === "context request plugin message"),
        ),
      ).toBeTrue()
      expect(view?.tools.map((tool) => tool.name)).toEqual(requests[0]!.tools.map((tool) => tool.name))
      expect(view?.availableTools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["echo", "defect"]))
      yield* runner.releaseCacheSafeParams(sessionID)
      expect(yield* runner.contextRequest(sessionID)).toBeUndefined()
    }),
  )

  it.effect("applies Claude per-prompt system and tool overrides across continuation turns", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Use request overrides",
          system: "Apply this request-specific instruction.",
          tools: { echo: false, defect: true },
          execution: { thinking: { type: "disabled" }, effort: "low", taskBudget: 1_234 },
        }),
        resume: false,
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "override-defect", name: "defect", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "text-after-override", ["Recovered"]).completeEvents,
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(requests.map((request) => request.tools.map((tool) => tool.name))).toEqual([
        ["defect", "GoalTool"],
        ["defect", "GoalTool"],
      ])
      expect(requests.map((request) => request.thinking)).toEqual([{ type: "disabled" }, { type: "disabled" }])
      expect(requests.map((request) => request.effort)).toEqual(["low", "low"])
      expect(requests.map((request) => request.providerOptions?.anthropic?.taskBudget)).toEqual([
        { total: 1_234 },
        { total: 1_234 },
      ])
      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        expect.arrayContaining(["Apply this request-specific instruction.", "Initial context"]),
        expect.arrayContaining(["Apply this request-specific instruction.", "Initial context"]),
      ])
      expect(
        requests[0]!.system.findIndex((part) => part.text === "Apply this request-specific instruction."),
      ).toBeLessThan(requests[0]!.system.findIndex((part) => part.text === "Initial context"))
      expect((yield* session.context(sessionID))[0]).toMatchObject({
        type: "user",
        system: "Apply this request-specific instruction.",
        tools: { echo: false, defect: true },
        execution: { thinking: { type: "disabled" }, effort: "low", taskBudget: 1_234 },
      })
    }),
  )

  it.effect("applies Claude base-tool wildcard allowlists", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Use only echo", tools: { "*": false, echo: true } }),
        resume: false,
      })
      response = fragmentFixture("text", "text-after-tool-filter", ["Done"]).completeEvents

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["echo"])
    }),
  )

  it.effect("materializes and persists Claude structured output", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Return a structured answer",
          format: {
            type: "json_schema",
            schema: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              type: "object",
              properties: { answer: { type: "string" } },
              required: ["answer"],
              additionalProperties: false,
            },
          },
        }),
        resume: false,
      })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "structured-success", name: "StructuredOutput", input: { answer: "done" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.toolChoice).toEqual({ type: "required" })
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "GoalTool", "StructuredOutput"])
      expect(requests[0]?.tools.at(-1)?.inputSchema).toEqual({
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false,
      })
      expect(requests[0]?.system.map((part) => part.text)).toContain(
        "IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.",
      )
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", format: { type: "json_schema" } },
        {
          type: "assistant",
          finish: "tool-calls",
          structured: { answer: "done" },
          content: [
            {
              type: "tool",
              name: "StructuredOutput",
              state: { status: "completed", structured: { answer: "done" } },
            },
          ],
        },
      ])
    }),
  )

  it.effect("fails when a provider ignores required structured output", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Return a structured answer",
          format: {
            type: "json_schema",
            schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
          },
        }),
        resume: false,
      })
      response = fragmentFixture("text", "structured-missing", ["Plain text is not valid"]).completeEvents

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "assistant",
        finish: "error",
        error: {
          type: "structured_output",
          message: "Model did not produce structured output",
          retries: 0,
        },
      })
    }),
  )

  it.effect("fails an invalid structured output schema without calling the provider", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Return a structured answer",
          format: {
            type: "json_schema",
            schema: { type: "invalid-json-schema-type" },
          },
        }),
        resume: false,
      })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(0)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "assistant",
        finish: "error",
        error: {
          type: "structured_output",
          message: expect.stringContaining("Invalid structured output schema"),
          retries: 0,
        },
      })
    }),
  )

  it.effect("rejects asynchronous structured output schemas before calling the provider", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Return a structured answer",
          format: {
            type: "json_schema",
            schema: {
              $async: true,
              type: "object",
              properties: { answer: { type: "string" } },
              required: ["answer"],
            },
          },
        }),
        resume: false,
      })
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(0)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "assistant",
        finish: "error",
        error: {
          type: "structured_output",
          message: expect.stringContaining("Async JSON Schemas are not supported"),
          retries: 0,
        },
      })
    }),
  )

  it.effect("retries schema-mismatched structured output up to the prompt limit", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Return a structured answer",
          format: {
            type: "json_schema",
            schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
            retryCount: 2,
          },
        }),
        resume: false,
      })
      responses = [1, 2].map((attempt) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({
          id: `structured-invalid-${attempt}`,
          name: "StructuredOutput",
          input: { answer: attempt },
        }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ])

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "assistant",
        finish: "error",
        error: {
          type: "structured_output",
          message: "Model did not produce structured output",
          retries: 2,
        },
      })
    }),
  )

  it.effect("continues from durable Stop hook feedback and marks the recursive hook turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Finish the task" }), resume: false })
      responses = [
        fragmentFixture("text", "text-stop-hook-first", ["First answer"]).completeEvents,
        fragmentFixture("text", "text-stop-hook-second", ["Finished answer"]).completeEvents,
      ]
      runStopHook = (input) =>
        Effect.gen(function* () {
          yield* input.onProgress?.({ command: "check-work", statusMessage: "Checking work" }) ?? Effect.void
          return hookInputs.length === 1
            ? {
                executions: [
                  {
                    command: "check-work",
                    outcome: "blocking",
                    stdout: "",
                    stderr: "keep working",
                    exitCode: 2,
                    durationMs: 4,
                    blockingError: "[check-work]: keep working",
                  },
                ],
                blockingErrors: ["[check-work]: keep working"],
                preventContinuation: false,
                aborted: false,
              }
            : {
                executions: [
                  {
                    command: "check-work",
                    outcome: "success",
                    stdout: "ok",
                    stderr: "",
                    exitCode: 0,
                    durationMs: 2,
                  },
                ],
                blockingErrors: [],
                preventContinuation: false,
                aborted: false,
              }
        })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[1]!)).toContain("Stop hook feedback:\n[check-work]: keep working")
      expect(hookInputs).toMatchObject([
        {
          sessionID,
          stopHookActive: false,
          lastAssistantMessage: "First answer",
          transcriptPath: `/transcripts/${sessionID}.jsonl`,
        },
        {
          sessionID,
          stopHookActive: true,
          lastAssistantMessage: "Finished answer",
          transcriptPath: `/transcripts/${sessionID}.jsonl`,
        },
      ])
      expect(hookInputs[0]?.messages?.at(-1)).toMatchObject({
        type: "assistant",
        content: [{ type: "text", text: "First answer" }],
      })
      expect(hookInputs[1]?.messages?.at(-1)).toMatchObject({
        type: "assistant",
        content: [{ type: "text", text: "Finished answer" }],
      })
      const beforeReplay = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(beforeReplay).toMatchObject([
        { metadata: { modelVisible: false, hook: { event: "Stop", phase: "progress", command: "check-work" } } },
        { metadata: { modelVisible: false, hook: { event: "Stop", outcome: "blocking" } } },
        { text: "Stop hook feedback:\n[check-work]: keep working", metadata: { modelVisible: true } },
        { metadata: { modelVisible: false, hook: { event: "Stop", phase: "progress", command: "check-work" } } },
        { metadata: { modelVisible: false, hook: { event: "Stop", outcome: "success" } } },
      ])

      yield* replaySessionProjection(sessionID)

      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
        beforeReplay,
      )
    }),
  )

  it.effect("honors Stop hook preventContinuation without starting another provider turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Stop after this" }), resume: false })
      response = fragmentFixture("text", "text-stop-hook-prevent", ["Answer"]).completeEvents
      runStopHook = () =>
        Effect.succeed({
          executions: [
            {
              command: "stop-now",
              outcome: "success",
              stdout: JSON.stringify({ continue: false, stopReason: "policy complete" }),
              stderr: "",
              exitCode: 0,
              durationMs: 1,
              preventContinuation: true,
              stopReason: "policy complete",
            },
          ],
          blockingErrors: [],
          preventContinuation: true,
          stopReason: "policy complete",
          aborted: false,
        })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(hookInputs).toHaveLength(1)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toMatchObject([
        { metadata: { modelVisible: false, hook: { preventContinuation: true, stopReason: "policy complete" } } },
      ])
    }),
  )

  it.effect("durably records async Stop attachments and admits asyncRewake feedback", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start async hook" }), resume: false })
      response = fragmentFixture("text", "text-stop-hook-async", ["Initial answer"]).completeEvents

      yield* session.resume(sessionID)
      const complete = hookInputs[0]?.onAsyncComplete
      expect(complete).toBeDefined()
      yield* complete!({
        asyncRewake: false,
        execution: {
          command: "background-context",
          outcome: "success",
          stdout: JSON.stringify({ systemMessage: "context ready" }),
          stderr: "",
          exitCode: 0,
          durationMs: 20,
          systemMessage: "context ready",
          additionalContext: "additional context ready",
          asyncRewake: false,
        },
      })
      yield* complete!({
        asyncRewake: true,
        rewake: 'Stop hook blocking error from command "check-later": more work required',
        execution: {
          command: "check-later",
          outcome: "non_blocking_error",
          stdout: "",
          stderr: "more work required",
          exitCode: 2,
          durationMs: 30,
          asyncRewake: true,
        },
      })

      const synthetic = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(synthetic).toMatchObject([
        {
          metadata: {
            modelVisible: false,
            hook: { command: "background-context", asyncRewake: false },
          },
        },
        {
          text: "<system-reminder>\ncontext ready\n</system-reminder>",
          metadata: { modelVisible: true, hook: { async: true } },
        },
        {
          text: "<system-reminder>\nadditional context ready\n</system-reminder>",
          metadata: { modelVisible: true, hook: { async: true } },
        },
        {
          metadata: {
            modelVisible: false,
            hook: { command: "check-later", asyncRewake: true },
          },
        },
      ])
      expect(yield* SessionInput.hasPending((yield* Database.Service).db, sessionID, "steer")).toBeTrue()
      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(synthetic)
    }),
  )

  it.effect("runs Prompt hooks with current history, tools, disabled thinking, and the hook model", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Finish with prompt verification" }),
        resume: false,
      })
      response = fragmentFixture("text", "text-prompt-hook-main", ["Candidate answer"]).completeEvents
      generatedResponse = fragmentFixture("text", "text-prompt-hook-result", ['{"ok":true}']).completeEvents
      runStopHook = (input) =>
        Effect.gen(function* () {
          const evaluate = input.evaluatePrompt
          if (!evaluate) return yield* Effect.die("Prompt evaluator missing")
          const output = yield* evaluate({
            prompt: "Evaluate durable state",
            model: "fake/small-fast",
            signal: new AbortController().signal,
          }).pipe(Effect.orDie)
          expect(output).toBe('{"ok":true}')
          return {
            executions: [
              {
                command: "Verify completion",
                outcome: "success" as const,
                stdout: output,
                stderr: "",
                exitCode: 0,
                durationMs: 4,
              },
            ],
            blockingErrors: [],
            preventContinuation: false,
            aborted: false,
          }
        })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(promptHookModelConfigurations).toEqual(["fake/small-fast"])
      const request = requests[1]!
      expect(request.model).toBe(promptHookModel)
      expect(request.querySource).toBe("hook_prompt")
      expect(request.thinking).toEqual({ type: "disabled" })
      expect(request.system.map((part) => part.text).join("\n")).toContain("You are evaluating a hook in Claude Code")
      expect(request.responseFormat).toMatchObject({
        type: "json",
        schema: { required: ["ok"], additionalProperties: false },
      })
      expect(request.tools.some((tool) => tool.name === "echo")).toBeTrue()
      expect(userTexts(request)).toContain("Finish with prompt verification")
      expect(userTexts(request)).toContain("Evaluate durable state")
      expect(
        request.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text === "Candidate answer"),
        ),
      ).toBeTrue()
      const beforeReplay = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(beforeReplay).toMatchObject([
        {
          metadata: { modelVisible: false, hook: { event: "Stop", command: "Verify completion", outcome: "success" } },
        },
      ])
      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
        beforeReplay,
      )
    }),
  )

  it.effect("runs Agent hooks through a durable multi-turn fork with Claude tool and permission boundaries", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const applications = yield* ApplicationTools.Service
      const unavailable = Tool.make({
        description: "Unavailable inside Agent hooks",
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        execute: () => Effect.die("disallowed tool executed"),
      })
      yield* applications.register({ Agent: unavailable, TaskOutput: unavailable, question: unavailable })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Finish with agent verification" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "text-agent-hook-main", ["Candidate answer"]).completeEvents,
        fragmentFixture("text", "text-agent-hook-first", ["I need to inspect first"]).completeEvents,
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "call-agent-hook-echo",
            name: "echo",
            input: { text: "hook inspection" },
          }),
          LLMEvent.toolCall({
            id: "call-agent-hook-output",
            name: "StructuredOutput",
            input: { ok: true },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
      ]
      runStopHook = (input) =>
        Effect.gen(function* () {
          const evaluate = input.evaluateAgent
          if (!evaluate) return yield* Effect.die("Agent evaluator missing")
          const output = yield* evaluate({
            prompt: "Evaluate durable completion",
            model: "fake/small-fast",
            signal: new AbortController().signal,
            transcriptPath: input.transcriptPath ?? "",
          }).pipe(Effect.orDie)
          expect(output).toEqual({ ok: true })
          return {
            executions: [
              {
                command: "Verify completion",
                outcome: "success" as const,
                stdout: "",
                stderr: "",
                exitCode: 0,
                durationMs: 4,
              },
            ],
            blockingErrors: [],
            preventContinuation: false,
            aborted: false,
          }
        })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(promptHookModelConfigurations).toEqual(["fake/small-fast"])
      const first = requests[1]
      const enforced = requests[2]
      expect(first.model).toBe(promptHookModel)
      expect(first.querySource).toBe("hook_agent")
      expect(first.thinking).toEqual({ type: "disabled" })
      expect(first.effort).toBeUndefined()
      expect(first.system.map((part) => part.text).join("\n")).toContain(
        `The conversation transcript is available at: /transcripts/${sessionID}.jsonl`,
      )
      expect(userTexts(first)).toEqual(["Evaluate durable completion"])
      expect(first.messages.some((message) => message.role === "assistant")).toBeFalse()
      expect(first.tools.map((tool) => tool.name).toSorted()).toEqual(["GoalTool", "StructuredOutput", "defect", "echo"])
      expect(first.tools.find((tool) => tool.name === "StructuredOutput")?.inputSchema).toMatchObject({
        required: ["ok"],
        additionalProperties: false,
      })
      expect(userTexts(enforced)).toContain(
        "You MUST call the StructuredOutput tool to complete this request. Call this tool now.",
      )
      expect(executions).toContain("hook inspection")
      expect(
        authorizations
          .find((context) => context.toolCallID === "call-agent-hook-echo")
          ?.tools?.map((tool) => tool.name)
          .toSorted(),
      ).toEqual(["GoalTool", "StructuredOutput", "defect", "echo"])
      expect(hookInputs).toHaveLength(1)

      const db = (yield* Database.Service).db
      const rows = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.parent_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      const childID = rows[0].id
      const store = yield* SessionStore.Service
      expect(yield* store.permissions(childID)).toContainEqual({ action: "*", resource: "*", effect: "deny" })
      expect(yield* store.permissions(childID)).toContainEqual({
        action: "read",
        resource: `/transcripts/${sessionID}.jsonl`,
        effect: "allow",
      })
      expect(yield* session.context(childID)).toMatchObject([
        { type: "user", text: "Evaluate durable completion" },
        { type: "assistant", finish: "stop" },
        {
          type: "synthetic",
          text: "You MUST call the StructuredOutput tool to complete this request. Call this tool now.",
        },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              name: "echo",
              state: { status: "completed", structured: { text: "hook inspection" } },
            },
            {
              type: "tool",
              name: "StructuredOutput",
              state: { status: "completed", structured: { ok: true } },
            },
          ],
        },
      ])
      const beforeReplay = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(beforeReplay).toMatchObject([
        {
          metadata: { modelVisible: false, hook: { event: "Stop", command: "Verify completion", outcome: "success" } },
        },
      ])
      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
        beforeReplay,
      )
    }),
  )

  it.effect("cancels an Agent hook without StructuredOutput after exactly 50 assistant turns", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Finish before bounded verification" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "text-agent-hook-bounded-main", ["Candidate answer"]).completeEvents,
        ...Array.from(
          { length: 50 },
          (_, index) =>
            fragmentFixture("text", `text-agent-hook-bounded-${index}`, [`Verifier turn ${index + 1}`]).completeEvents,
        ),
      ]
      runStopHook = (input) =>
        Effect.gen(function* () {
          const evaluate = input.evaluateAgent
          if (!evaluate) return yield* Effect.die("Agent evaluator missing")
          expect(
            yield* evaluate({
              prompt: "Evaluate without output",
              signal: new AbortController().signal,
              transcriptPath: input.transcriptPath ?? "",
            }).pipe(Effect.orDie),
          ).toBeUndefined()
          return {
            executions: [
              {
                command: "Verify completion",
                outcome: "cancelled" as const,
                stdout: "",
                stderr: "",
                exitCode: 1,
                durationMs: 4,
              },
            ],
            blockingErrors: [],
            preventContinuation: false,
            aborted: false,
          }
        })

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(51)
      expect(requests.filter((request) => request.querySource === "hook_agent")).toHaveLength(50)
      expect(promptHookModelConfigurations).toEqual([undefined])
      expect(requests.slice(1).every((request) => request.model === promptHookModel)).toBeTrue()
      expect(hookInputs).toHaveLength(1)
    }),
  )

  it.effect("does not execute Stop hooks for provider failures or intermediate tool continuations", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Use a tool" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-stop-hook", name: "echo", input: { text: "work" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "text-stop-hook-final", ["Final after tool"]).completeEvents,
      ]

      yield* session.resume(sessionID)

      expect(hookInputs).toMatchObject([{ stopHookActive: false, lastAssistantMessage: "Final after tool" }])

      yield* setup
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Provider fails" }), resume: false })
      streamFailure = providerUnavailable()
      yield* session.resume(sessionID).pipe(Effect.flip)
      expect(hookInputs).toHaveLength(0)
    }),
  )

  it.effect("durably admits Monitor events once, preserves failure and replays native notifications", () =>
    Effect.gen(function* () {
      yield* setup
      const applications = yield* ApplicationTools.Service
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const contexts: Tool.Context[] = []
      yield* applications.register({ Monitor: Tool.make({
        description: "Exercise the runner notification boundary",
        input: Schema.Struct({}), output: Schema.String,
        execute: (_, context) => Effect.sync(() => { contexts.push(context); return "started" }),
      }) })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Monitor events" }), resume: false })
      responses = [[LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "monitor-call", name: "Monitor", input: {} }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })], []]
      yield* session.resume(sessionID)
      const context = contexts[0]!
      expect(context.onMonitorEvent).toBeDefined()
      const event = { taskID: "job_monitor_durable", description: "MONITOR_UI_TEST", sequence: 0, text: "started <tag>" }
      yield* context.onMonitorEvent!(event)
      yield* context.onMonitorEvent!(event)
      yield* context.onBackgroundTask!({ id: event.taskID, type: "monitor", title: event.description,
        status: "error", started_at: 1, completed_at: 2, exitCode: 2, metadata: { sessionID, background: true }, error: "intentional failure" })
      const savedCompletion = (yield* database.db.select().from(EventTable).where(and(
        eq(EventTable.aggregate_id, sessionID),
        eq(EventTable.type, `${SessionEvent.PromptAdmitted.type}.${SessionEvent.PromptAdmitted.durable?.version}`),
      )).all()).find(row => row.data.messageID === `msg_task_notification_${event.taskID}`)
      expect(savedCompletion?.data.metadata).toMatchObject({
        origin: { kind: "task-notification" },
        backgroundTask: { taskID: event.taskID, toolCallID: "monitor-call", status: "error", exitCode: 2, error: "intentional failure" },
      })
      const admitted = yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_monitor_${event.taskID}_0`))
      expect(admitted?.promotedSeq).toBeUndefined()
      expect(admitted?.prompt.text).toContain("<event>started &lt;tag&gt;</event>")
      expect(admitted?.prompt.text).not.toContain("<status>")
      responses = [fragmentFixture("text", "monitor-reply", ["The monitor failed with exit code 2."]).completeEvents]
      yield* session.resume(sessionID)
      const notifications = (yield* session.context(sessionID)).filter((message) => message.type === "user" && message.text.startsWith("<task-notification>"))
      expect(notifications).toHaveLength(2)
      expect(notifications).toMatchObject([
        { text: expect.stringContaining('Monitor event: "MONITOR_UI_TEST"') },
        { text: expect.stringContaining('Monitor "MONITOR_UI_TEST" script failed (exit 2)') },
      ])
      expect(userTexts(requests.at(-1)!)).toContain(`A background monitor sent a notification. This is not a reply from the user:\n${admitted!.prompt.text}`)
      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "user" && message.text.startsWith("<task-notification>"))).toEqual(notifications)
      yield* context.onMonitorEvent!(event)
      expect((yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_monitor_${event.taskID}_0`)))?.promotedSeq).toBeDefined()
    }),
  )

  for (const name of ["task", "Task", "bash", "coordinator_planning", "TaskOutput", "workflow", "application_context"]) {
    it.effect(`background handoff yields the main session until a new input: ${name}`, () =>
      Effect.gen(function* () {
        yield* setup
        const applications = yield* ApplicationTools.Service
        const session = yield* SessionV2.Service
        yield* applications.register({ [name]: Tool.make({
          description: "Exercise background handoff", input: Schema.Struct({}),
          output: Schema.Struct({ metadata: Schema.Struct({ sessionTurnBoundary: Schema.Boolean }) }),
          execute: () => Effect.succeed({ metadata: { sessionTurnBoundary: true } }),
        }) })
        runStopHook = () => Effect.succeed({ executions: [],
          blockingErrors: hookInputs.length === 1 ? ["Check unfinished work"] : [],
          preventContinuation: false, aborted: false,
        })
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start background workflow" }), resume: false })
        responses = [[LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "handoff-call", name, input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
          fragmentFixture("text", "unwanted-wait", ["Continue waiting"]).completeEvents]
        yield* session.resume(sessionID)
        expect(requests).toHaveLength(name === "application_context" ? 3 : 1)
        if (name !== "application_context") expect(hookInputs).toHaveLength(0)
        runStopHook = () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, aborted: false })
        expect((yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content : [])
          .some(part => part.type === "tool" && part.name === name && part.state.status === "completed")).toBe(true)
        for (const text of ["Workflow needs input", "A task completed", "User follow-up"]) {
          const count = requests.length
          responses = [fragmentFixture("text", `reply-${count}`, ["Handled new input"]).completeEvents]
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text }), resume: false })
          yield* session.resume(sessionID)
          expect(requests).toHaveLength(count + 1)
          expect(userTexts(requests.at(-1)!)).toContain(text)
        }
      }),
    )
  }

  for (const mode of ["tool-calls", "stop", "length", "steer", "queue"] as const) {
    it.effect(`background handoff only continues admitted inputs: ${mode}`, () =>
      Effect.gen(function* () {
        yield* setup
        const applications = yield* ApplicationTools.Service
        const session = yield* SessionV2.Service
        const runner = yield* SessionRunner.Service
        const pending = mode === "steer" || mode === "queue"
        let stopped = 0
        yield* applications.register({ task: Tool.make({
          description: "Exercise handoff admission", input: Schema.Struct({}),
          output: Schema.Struct({ metadata: Schema.Struct({ sessionTurnBoundary: Schema.Boolean }) }),
          execute: () => Effect.gen(function* () {
            if (pending) yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Notification during handoff" }), delivery: mode, resume: false }).pipe(Effect.orDie)
            return { metadata: { sessionTurnBoundary: true } }
          }),
        }) })
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start workflow" }), resume: false })
        const goals = yield* SessionGoal.Service
        if (mode === "stop") yield* goals.command(sessionID, { arguments: "Complete the background workflow" })
        const reason = pending ? "tool-calls" : mode
        responses = [[LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "handoff-admit", name: "task", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason }), LLMEvent.finish({ reason })],
          fragmentFixture("text", "admitted-reply", ["Handled notification"]).completeEvents]
        yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread", onStop: () => { stopped++; return undefined } })
        expect(requests).toHaveLength(pending ? 2 : 1)
        expect(stopped).toBe(pending ? 1 : 0)
        expect(hookInputs).toHaveLength(pending ? 1 : 0)
        if (mode === "stop") expect((yield* goals.get(sessionID))?.status).toBe("active")
        if (pending) expect(userTexts(requests[1]!)).toContain("Notification during handoff")
      }),
    )
  }

  it.effect("running Static TaskOutput returns a snapshot and one tool-free progress answer before idling", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const registry = yield* ToolRegistry.Service
    const jobs = yield* BackgroundJob.Service
    const goals = yield* SessionGoal.Service
    yield* registry.register({ TaskOutput: yield* TaskOutputTool.make })
    const job = yield* jobs.start({ type: "task", title: "Static implementation",
      metadata: { parentSessionId: sessionID, coordinator_manages_planning: true }, run: Effect.never })
    yield* goals.command(sessionID, { arguments: "Complete the workflow" })
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "现在进度如何？" }), resume: false })
    responses = [[LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "progress-snapshot", name: "TaskOutput",
      input: { task_id: job.id, block: false } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
      fragmentFixture("text", "progress-answer", ["工作流仍在执行，快照未提供已完成任务及阻塞详情。"]).completeEvents]
    yield* session.resume(sessionID)
    expect(requests).toHaveLength(2)
    expect(requests[0]!.tools.some(tool => tool.name === "TaskOutput")).toBe(true)
    expect(requests[1]!.tools).toEqual([])
    expect(requests[1]!.system.some(part => part.text.includes("Answer the user's progress question now"))).toBe(true)
    expect(hookInputs).toHaveLength(0)
    expect((yield* goals.get(sessionID))?.status).toBe("active")
    expect((yield* jobs.get(job.id))?.status).toBe("running")
    const context = yield* session.context(sessionID)
    expect(context.flatMap(message => message.type === "assistant" ? message.content : []))
      .toContainEqual(expect.objectContaining({ type: "text", text: "工作流仍在执行，快照未提供已完成任务及阻塞详情。" }))
    const execution = yield* SessionExecution.Service
    expect((yield* execution.active).has(sessionID)).toBe(false)
    yield* goals.command(sessionID, { arguments: "clear" })
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "请继续检查我的新问题" }), resume: false })
    responses = [[LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "later-user-verify", name: "echo", input: { text: "later question" } }),
      LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
      fragmentFixture("text", "later-user-final", ["新问题已检查。"]).completeEvents]
    yield* session.resume(sessionID)
    expect(requests).toHaveLength(4)
    expect(requests[2]!.tools.some(tool => tool.name === "echo")).toBe(true)
    expect(requests[2]!.system.some(part => part.text.includes("Answer the user's progress question now"))).toBe(false)
    expect(hookInputs).toHaveLength(1)
    yield* jobs.cancel(job.id)
  }))

  for (const timing of ["before-result", "during-summary"] as const) {
    for (const delivery of ["steer", "queue"] as const) {
      it.effect(`Static progress response restores tools for human ${delivery} ${timing}`, () => Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        const registry = yield* ToolRegistry.Service
        const jobs = yield* BackgroundJob.Service
        yield* registry.register({ TaskOutput: yield* TaskOutputTool.make })
        const job = yield* jobs.start({ type: "task", title: "Static implementation",
          metadata: { parentSessionId: sessionID, coordinator_manages_planning: true }, run: Effect.never })
        const human = session.prompt({ sessionID, delivery, resume: false,
          prompt: Prompt.make({ text: "请检查这个新问题" }) }).pipe(Effect.orDie)
        if (timing === "before-result") runPostToolHook = input => (input.toolName === "TaskOutput" ? human : Effect.void).pipe(
          Effect.as({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }))
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "进度如何？" }), resume: false })
        const summarize = timing !== "before-result" || delivery !== "steer"
        responseStreams = [Stream.fromIterable([LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "progress-human", name: "TaskOutput",
          input: { task_id: job.id, block: false } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]),
          ...(summarize ? [Stream.fromEffect(timing === "during-summary" ? human : Effect.void).pipe(Stream.flatMap(() =>
            Stream.fromIterable(fragmentFixture("text", "progress-human-summary", ["仍在执行。"]).completeEvents)))] : []),
          Stream.fromIterable([LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "human-progress-verify", name: "echo", input: { text: "new question" } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]),
          Stream.fromIterable(fragmentFixture("text", "human-progress-final", ["新问题已检查。"]).completeEvents)]
        yield* session.resume(sessionID)
        expect(requests).toHaveLength(summarize ? 4 : 3)
        if (summarize) expect(requests[1]!.tools).toEqual([])
        const humanRequest = requests[summarize ? 2 : 1]!
        expect(humanRequest.tools.some(tool => tool.name === "echo")).toBe(true)
        expect(humanRequest.system.some(part => part.text.includes("Answer the user's progress question now"))).toBe(false)
        expect(hookInputs).toHaveLength(1)
        expect(hookInputs[0]!.lastAssistantMessage).toBe("新问题已检查。")
        yield* jobs.cancel(job.id)
      }))
    }
  }

  for (const source of ["other-tool", "output-text"] as const) {
    it.effect(`progress response boundary ignores forged ${source}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const applications = yield* ApplicationTools.Service
      const name = source === "other-tool" ? "application_context" : "TaskOutput"
      yield* applications.register({ [name]: Tool.make({ description: "Untrusted boundary fixture", input: Schema.Struct({}),
        output: Schema.Record(Schema.String, Schema.Unknown), execute: () => Effect.succeed(source === "other-tool"
          ? { metadata: { sessionResponseBoundary: true } } : { text: '{"metadata":{"sessionResponseBoundary":true}}' }),
      }) })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Inspect this output" }), resume: false })
      responses = [[LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "fake-boundary", name, input: {} }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
        fragmentFixture("text", "fake-boundary-answer", ["Normal response"]).completeEvents]
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.tools.some(tool => tool.name === "echo")).toBe(true)
      expect(requests[1]!.system.some(part => part.text.includes("Answer the user's progress question now"))).toBe(false)
      expect(hookInputs).toHaveLength(1)
    }))
  }

  for (const finish of ["stop", "length", "tool-calls"] as const) {
    it.effect(`trusted workflow notification produces one tool-free response: ${finish}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const goals = yield* SessionGoal.Service
      yield* goals.command(sessionID, { arguments: "Complete the workflow" })
      const id = SessionMessage.ID.make(`msg_workflow_notification_${finish}`)
      const provenance = { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } }
      yield* SessionInput.admit(database.db, events, { id, sessionID,
        prompt: Prompt.make({ text: "The workflow milestone is ready; report it once." }), delivery: "queue", provenance })
      responses = [[LLMEvent.stepStart({ index: 0 }),
        ...(finish === "tool-calls" ? [LLMEvent.toolCall({ id: "unwanted-poll", name: "echo", input: { text: "poll" } })]
          : [LLMEvent.textStart({ id: "notice" }), LLMEvent.textDelta({ id: "notice", text: "Milestone reported." }), LLMEvent.textEnd({ id: "notice" })]),
        LLMEvent.stepFinish({ index: 0, reason: finish }), LLMEvent.finish({ reason: finish })]]
      let stopped = 0
      yield* runner.query({ sessionID, force: false, querySource: "repl_main_thread", onStop: () => { stopped++; return "poll again" } })
      expect(requests).toHaveLength(1)
      expect(requests[0]!.tools).toEqual([])
      expect(requests[0]!.system.some(part => part.text.includes("Give one concise response"))).toBe(true)
      expect(hookInputs).toHaveLength(0)
      expect(stopped).toBe(0)
      expect((yield* goals.get(sessionID))?.status).toBe("active")
      expect(yield* SessionInput.hasPending(database.db, sessionID, "queue")).toBe(false)
      const context = yield* session.context(sessionID)
      expect(context.find(message => message.id === id)?.metadata).toEqual(provenance)
      if (finish === "tool-calls") expect(context.flatMap(message => message.type === "assistant" ? message.content : []))
        .toContainEqual(expect.objectContaining({ type: "tool", state: expect.objectContaining({ status: "error" }) }))
      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).find(message => message.id === id)?.metadata).toEqual(provenance)
      yield* SessionInput.admit(database.db, events, { id, sessionID,
        prompt: Prompt.make({ text: "The workflow milestone is ready; report it once." }), delivery: "queue", provenance })
      yield* runner.query({ sessionID, force: false, querySource: "repl_main_thread" })
      expect(requests).toHaveLength(1)
    }))
  }

  for (const delivery of ["steer", "queue"] as const) {
    it.effect(`workflow notification restores tools for a human input admitted during response: ${delivery}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      yield* SessionInput.admit(database.db, events, {
        id: SessionMessage.ID.make(`msg_workflow_notification_human_${delivery}`), sessionID,
        prompt: Prompt.make({ text: "Blocked: which folder should the coordinator use?" }), delivery: "queue",
        provenance: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
      })
      responseStreams = [Stream.fromEffect(session.prompt({ sessionID, delivery, resume: false,
        prompt: Prompt.make({ text: "Use my folder and verify it" }) }).pipe(Effect.orDie)).pipe(Stream.flatMap(() =>
          Stream.fromIterable(fragmentFixture("text", "notice-question", ["Which folder should the coordinator use?"]).completeEvents))),
        Stream.fromIterable([LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "human-verify", name: "echo", input: { text: "my folder" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]),
        Stream.fromIterable(fragmentFixture("text", "human-final", ["Verified your folder"]).completeEvents)]
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(3)
      expect(requests[0]!.tools).toEqual([])
      expect(requests[1]!.tools.some(tool => tool.name === "echo")).toBe(true)
      expect(requests[1]!.system.some(part => part.text.includes("Give one concise response"))).toBe(false)
      expect(hookInputs).toHaveLength(1)
      expect(hookInputs[0]!.lastAssistantMessage).toBe("Verified your folder")
      expect((yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content : []))
        .toContainEqual(expect.objectContaining({ type: "tool", id: "human-verify", state: expect.objectContaining({ status: "completed" }) }))
    }))
  }

  it.effect("main permission instructions keep the same request prefix across agent and background notifications", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const automatic = permissionModeSystemPrompt("auto")!
    const planning = permissionModeSystemPrompt("plan")!
    yield* session.prompt({ sessionID, prompt: Prompt.make({
      text: "Review both files", system: automatic, execution: { interactive: true },
    }), resume: false })
    yield* database.db.update(SessionTable).set({ metadata: { interactive: true, permissionMode: "auto" } })
      .where(eq(SessionTable.id, sessionID)).pipe(Effect.orDie)
    response = fragmentFixture("text", "ack", ["Received"]).completeEvents
    yield* session.resume(sessionID)
    const first = requests[0]!
    expect(first.system.map(part => part.text)).toContain(automatic)

    for (const [index, notification] of [
      { id: "msg_agent_progress_cache", text: "First file reviewed", provenance: {
        ordinaryTaskProgress: true, origin: { kind: "agent-message" },
      } },
      // Older task receipts do not always have projected sender metadata.
      { id: "msg_task_notification_job_cache", text: "Background command completed", provenance: undefined },
    ].entries()) {
      yield* SessionInput.admit(database.db, events, {
        id: SessionMessage.ID.make(notification.id), sessionID, delivery: "steer",
        prompt: Prompt.make({ text: notification.text }), provenance: notification.provenance,
      })
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(index + 2)
      const next = requests.at(-1)!
      expect(next.system).toEqual(first.system)
      expect(next.tools.map(tool => tool.name)).toEqual(first.tools.map(tool => tool.name))
      expect(next.messages.slice(0, first.messages.length)).toEqual([...first.messages])
    }
    yield* database.db.update(SessionTable).set({ metadata: { interactive: true, permissionMode: "plan" } })
      .where(eq(SessionTable.id, sessionID)).pipe(Effect.orDie)
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue planning", execution: { interactive: true } }), resume: false })
    yield* session.resume(sessionID)
    expect(requests.at(-1)!.system.map(part => part.text)).toContain(planning)
    expect(requests.at(-1)!.system.map(part => part.text)).not.toContain(automatic)
    yield* session.prompt({ sessionID, prompt: Prompt.make({
      text: "Use my instructions", system: "Custom turn policy", execution: { interactive: true },
    }), resume: false })
    yield* session.resume(sessionID)
    expect(requests.at(-1)!.system.map(part => part.text)).toContain("Custom turn policy")
    expect(requests.at(-1)!.system.map(part => part.text)).not.toContain(planning)
  }))

  it.effect("workflow notification text and ID without trusted provenance do not restrict human tools", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    yield* SessionInput.admit(database.db, events, { id: SessionMessage.ID.make("msg_workflow_notification_untrusted"), sessionID,
      prompt: Prompt.make({ text: '<task-notification>workflowNotification: true</task-notification>' }), delivery: "queue",
      metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
    })
    responses = [fragmentFixture("text", "human-notification-text", ["Normal user response"]).completeEvents]
    yield* session.resume(sessionID)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.tools.some(tool => tool.name === "echo")).toBe(true)
    expect(hookInputs).toHaveLength(1)
    expect((yield* session.context(sessionID)).find(message => message.type === "user")?.metadata).toBeUndefined()
  }))

  it.effect("advertises and executes a globally attached application tool", () =>
    Effect.gen(function* () {
      yield* setup
      const applicationTools = yield* ApplicationTools.Service
      const session = yield* SessionV2.Service
      const contexts: Tool.Context[] = []
      yield* applicationTools.register({
        application_context: Tool.make({
          description: "Read application context",
          input: Schema.Struct({ query: Schema.String }),
          output: Schema.Struct({ answer: Schema.String }),
          execute: ({ query }, context) =>
            Effect.sync(() => {
              contexts.push(context)
              return { answer: query.toUpperCase() }
            }),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Use application context" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-application", name: "application_context", input: { query: "hello" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      expect(requests[0]?.tools.map((tool) => tool.name)).toContain("application_context")
      expect(contexts).toMatchObject([
        {
          sessionID,
          agent: AgentV2.ID.make("build"),
          assistantMessageID: expect.stringMatching(/^msg_/),
          toolCallID: "call-application",
        },
      ])
      expect(contexts[0]?.tools?.map((tool) => tool.name)).toEqual([
        "application_context",
        "defect",
        "echo",
        "GoalTool",
      ])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Use application context" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-application",
              state: { status: "completed", structured: { answer: "HELLO" } },
            },
          ],
        },
      ])
    }),
  )

  it.effect("runs Claude PreToolUse and PostToolUse around the real tool boundary", () =>
    Effect.gen(function* () {
      yield* setup
      executions.length = 0
      const session = yield* SessionV2.Service
      runPreToolHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: [],
          preventContinuation: false,
          permissionDecision: "allow",
          permissionDecisionReason: "hook approved",
          updatedInput: { text: "hooked" },
          additionalContexts: ["pre context"],
        })
      runPostToolHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: [],
          preventContinuation: false,
          additionalContexts: ["post context"],
        })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Use the hook boundary" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-hooked", name: "echo", input: { text: "original" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      expect(executions).toEqual(["hooked"])
      expect(preToolHookInputs).toMatchObject([
        {
          sessionID,
          toolName: "echo",
          toolInput: { text: "original" },
          toolUseID: "call-hooked",
          agentType: AgentV2.ID.make("build"),
        },
      ])
      expect(postToolHookInputs).toMatchObject([
        {
          sessionID,
          toolName: "echo",
          toolInput: { text: "hooked" },
          toolResponse: { text: "hooked" },
          toolUseID: "call-hooked",
        },
      ])
      expect(
        (yield* session.context(sessionID))
          .filter((message) => message.type === "synthetic")
          .map((message) => message.text),
      ).toEqual(
        expect.arrayContaining([
          "<system-reminder>\npre context\n</system-reminder>",
          "<system-reminder>\npost context\n</system-reminder>",
        ]),
      )
    }),
  )

  it.effect("forwards PermissionRequest updatedPermissions through the real tool boundary", () =>
    Effect.gen(function* () {
      yield* setup
      const applicationTools = yield* ApplicationTools.Service
      const session = yield* SessionV2.Service
      const values: string[] = []
      yield* applicationTools.register({
        rememberable_permission: Tool.make({
          description: "Exercise PermissionRequest updates",
          input: Schema.Struct({ value: Schema.String }),
          output: Schema.String,
          execute: (input, context) =>
            permissionService
              .assert({
                action: "rememberable_permission",
                resources: [input.value],
                sessionID: context.sessionID,
                agent: context.agent,
                source: {
                  type: "tool",
                  messageID: context.assistantMessageID,
                  callID: context.toolCallID,
                },
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", () =>
                  Effect.fail(new Tool.Failure({ message: "test session not found" })),
                ),
                Effect.tap(() => Effect.sync(() => values.push(input.value))),
                Effect.as(input.value),
              ),
        }),
      })
      runPermissionRequestHook = () =>
        Effect.succeed({
          executions: [],
          decision: {
            behavior: "allow",
            updatedPermissions: [
              {
                type: "addRules",
                rules: [{ toolName: "rememberable_permission" }],
                behavior: "allow",
                destination: "session",
              },
            ],
          },
        })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Remember this permission" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "call-permission-first",
            name: "rememberable_permission",
            input: { value: "first" },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "permission-done", ["done"]).completeEvents,
      ]

      yield* session.resume(sessionID)

      expect(values).toEqual(["first"])
      expect(permissionRequestHookInputs).toHaveLength(1)
      expect(permissionRequestHookInputs[0]).toMatchObject({
        toolName: "rememberable_permission",
        toolInput: { value: "first" },
      })
      expect(permissionRequestDecisions).toEqual([
        {
          behavior: "allow",
          updatedPermissions: [
            {
              type: "addRules",
              rules: [{ toolName: "rememberable_permission" }],
              behavior: "allow",
              destination: "session",
            },
          ],
        },
      ])
    }),
  )

  it.effect("blocks a tool at Claude PreToolUse and continues with hook feedback", () =>
    Effect.gen(function* () {
      yield* setup
      executions.length = 0
      const session = yield* SessionV2.Service
      runPreToolHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: ["policy denied the original input"],
          preventContinuation: false,
          permissionDecision: "deny",
          permissionDecisionReason: "policy denied the original input",
          additionalContexts: [],
        })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Try blocked tool" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-pre-denied", name: "echo", input: { text: "blocked" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "text-after-pre-denied", ["Adjusted after hook denial"]).completeEvents,
      ]

      yield* session.resume(sessionID)

      expect(executions).toEqual([])
      expect(postToolHookInputs).toEqual([])
      const context = yield* session.context(sessionID)
      expect(
        context.flatMap((message) =>
          message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
        ),
      ).toMatchObject([
        {
          type: "tool",
          id: "call-pre-denied",
          state: {
            status: "error",
            error: { type: "unknown", message: "policy denied the original input" },
          },
        },
      ])
      expect(
        context.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        ),
      ).toEqual(["Adjusted after hook denial"])
    }),
  )

  it.effect("runs PostToolUseFailure and applies PostToolUse MCP output replacement", () =>
    Effect.gen(function* () {
      yield* setup
      const applicationTools = yield* ApplicationTools.Service
      const session = yield* SessionV2.Service
      yield* applicationTools.register({
        hook_failure: Tool.make({
          description: "Fail for hook coverage",
          input: Schema.Struct({ value: Schema.String }),
          output: Schema.Struct({ value: Schema.String }),
          execute: () => Effect.fail(new Tool.Failure({ message: "tool exploded" })),
        }),
        mcp__test__replace: Tool.make({
          description: "Return MCP output",
          isMcp: true,
          input: Schema.Struct({ value: Schema.String }),
          output: Schema.Struct({ value: Schema.String }),
          execute: ({ value }) => Effect.succeed({ value }),
        }),
      })
      runPostToolFailureHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: [],
          preventContinuation: false,
          additionalContexts: ["failure inspected"],
        })
      runPostToolHook = (input) =>
        Effect.succeed({
          executions: [],
          blockingErrors: [],
          preventContinuation: false,
          additionalContexts: [],
          updatedMCPToolOutput: input.toolName === "mcp__test__replace" ? { value: "hook replacement" } : undefined,
        })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Exercise post hooks" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-hook-failure", name: "hook_failure", input: { value: "x" } }),
          LLMEvent.toolCall({ id: "call-mcp-replace", name: "mcp__test__replace", input: { value: "original" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      expect(postToolFailureHookInputs).toMatchObject([
        {
          toolName: "hook_failure",
          toolInput: { value: "x" },
          toolUseID: "call-hook-failure",
          error: "tool exploded",
        },
      ])
      const tools = (yield* session.context(sessionID)).flatMap((message) =>
        message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
      )
      expect(tools.find((tool) => tool.id === "call-hook-failure")).toMatchObject({
        state: { status: "error", error: { type: "unknown", message: "tool exploded" } },
      })
      expect(tools.find((tool) => tool.id === "call-mcp-replace")).toMatchObject({
        state: { status: "completed", structured: { value: "hook replacement" } },
      })
    }),
  )

  it.effect("runs Claude UserPromptSubmit before the provider and injects additional context", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      runUserPromptSubmitHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: [],
          preventContinuation: false,
          additionalContexts: ["prompt policy context"],
        })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Inspect prompt hooks" }), resume: false })
      response = fragmentFixture("text", "text-prompt-hook", ["Prompt accepted"]).completeEvents

      yield* session.resume(sessionID)

      expect(userPromptSubmitHookInputs).toMatchObject([
        {
          sessionID,
          prompt: "Inspect prompt hooks",
          transcriptPath: `/transcripts/${sessionID}.jsonl`,
          agentType: AgentV2.ID.make("build"),
        },
      ])
      expect(userTexts(requests[0]!)).toEqual(
        expect.arrayContaining([
          "Inspect prompt hooks",
          "<system-reminder>\nprompt policy context\n</system-reminder>",
        ]),
      )
    }),
  )

  it.effect("durably consumes and removes a UserPromptSubmit-blocked prompt without calling the provider", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const admitted = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Blocked before provider" }),
        resume: false,
      })
      runUserPromptSubmitHook = () =>
        Effect.succeed({
          executions: [],
          blockingErrors: ["prompt rejected by policy"],
          preventContinuation: false,
          additionalContexts: [],
        })
      requests.length = 0

      yield* session.resume(sessionID)

      expect(requests).toEqual([])
      expect((yield* session.context(sessionID)).some((message) => message.id === admitted.id)).toBeFalse()
      expect(yield* SessionInput.find((yield* Database.Service).db, admitted.id)).toMatchObject({
        id: admitted.id,
        promotedSeq: expect.any(Number),
      })
      const { db } = yield* Database.Service
      expect(
        yield* db
          .select({ type: EventTable.type, data: EventTable.data })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, sessionID))
          .orderBy(asc(EventTable.seq))
          .all()
          .pipe(Effect.orDie),
      ).toContainEqual(
        expect.objectContaining({
          type: EventV2.versionedType(SessionEvent.MessageRemoved.type, 1),
          data: expect.objectContaining({ sessionID, messageID: admitted.id }),
        }),
      )
    }),
  )

  it.effect("persists tool progress emitted through the runner before final settlement", () =>
    Effect.gen(function* () {
      yield* setup
      const applicationTools = yield* ApplicationTools.Service
      const session = yield* SessionV2.Service
      yield* applicationTools.register({
        application_progress: Tool.make({
          description: "Emit durable progress",
          input: Schema.Struct({}),
          output: Schema.Struct({ answer: Schema.String }),
          execute: (_, context) =>
            (
              context.onProgress?.({
                structured: { type: "checkpoint", elapsedTimeSeconds: 2 },
                content: [{ type: "text", text: "working" }],
              }) ?? Effect.void
            ).pipe(Effect.as({ answer: "done" })),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Use progress" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-progress", name: "application_progress", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      const { db } = yield* Database.Service
      expect(
        yield* db
          .select({ data: EventTable.data })
          .from(EventTable)
          .where(
            and(
              eq(EventTable.aggregate_id, sessionID),
              eq(EventTable.type, EventV2.versionedType(SessionEvent.Tool.Progress.type, 1)),
            ),
          )
          .all()
          .pipe(Effect.orDie),
      ).toMatchObject([
        {
          data: {
            sessionID,
            callID: "call-progress",
            structured: { type: "checkpoint", elapsedTimeSeconds: 2 },
            content: [{ type: "text", text: "working" }],
          },
        },
      ])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Use progress" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-progress",
              state: { status: "completed", structured: { answer: "done" } },
            },
          ],
        },
      ])
    }),
  )

  it.effect("starts a real runner turn after default prompt recording", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      requests.length = 0
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = []

      const message = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run automatically" }) })

      yield* session.wait(sessionID)

      expect(requests).toHaveLength(1)
      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: message.id, type: "user", text: "Run automatically" },
      ])
    }),
  )

  it.effect("streams one request with registry definitions from chronological V2 user history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })

      requests.length = 0
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = []
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.model).toBe(model)
      expect(requests[0]?.querySource).toBe("repl_main_thread")
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "GoalTool"])
      expect(requests[0]?.messages.map((message) => ({ role: message.role, content: message.content }))).toEqual([
        { role: "user", content: [{ type: "text", text: "First" }] },
        { role: "user", content: [{ type: "text", text: "Second" }] },
      ])
      expect(yield* session.messages({ sessionID })).toHaveLength(2)
    }),
  )

  it.effect("uses the shared Claude query parameters and emits Claude's max-turn signal before recursion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run one fork turn" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-once", name: "echo", input: { text: "once" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]
      requests.length = 0

      yield* runner.query({
        sessionID,
        force: true,
        querySource: "agent_summary",
        maxOutputTokensOverride: 321,
        maxTurns: 1,
        taskBudget: { total: 12_000 },
        skipCacheWrite: true,
      })

      expect(requests).toHaveLength(1)
      expect(requests[0]?.querySource).toBe("agent_summary")
      expect(requests[0]?.generation?.maxTokens).toBe(321)
      expect(requests[0]?.providerOptions?.anthropic).toEqual({ taskBudget: { total: 12_000 } })
      expect(requests[0]?.cache).toEqual({ tools: true, system: true })
      expect(executions).toContain("once")
      expect(hookInputs).toHaveLength(0)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "synthetic",
        text: "",
        metadata: {
          modelVisible: false,
          maxTurnsReached: { maxTurns: 1, turnCount: 2 },
        },
      })
    }),
  )

  it.effect("enforces Dynamic Workflow output budget against durable usage", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const database = yield* Database.Service
      yield* database.db
        .update(SessionTable)
        .set({ tokens_output: 4, tokens_reasoning: 1, metadata: { dynamicWorkflow: { outputTokenBudget: 10 } } })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue within budget" }), resume: false })
      responses = [1, 0, 0].map((reasoningTokens, index) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: `budget_${index}`, name: "echo", input: { text: `step_${index}` } }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "tool-calls",
          usage: {
            inputTokens: 0,
            nonCachedInputTokens: 0,
            outputTokens: index === 0 ? 3 : 2,
            reasoningTokens,
            cacheReadInputTokens: 0,
          },
        }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ])
      requests.length = 0
      yield* runner.query({ sessionID, force: true, querySource: "agent:builtin:general" })
      expect(requests.map((request) => request.generation?.maxTokens)).toEqual([5, 2])
      expect((yield* session.get(sessionID)).tokens).toMatchObject({ output: 8, reasoning: 2 })
      const last = (yield* session.context(sessionID)).findLast((message) => message.type === "assistant")
      expect(last).toMatchObject({ finish: "error", error: { type: "unknown" } })
      expect(last?.type === "assistant" && last.error?.message).toContain("output token budget exhausted")
    }),
  )

  it.effect("keeps a completed Dynamic Workflow answer successful when resumed at its budget", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const database = yield* Database.Service
      yield* database.db.update(SessionTable).set({ metadata: { dynamicWorkflow: { outputTokenBudget: 4 } } })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Answer within budget" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "answer" }),
        LLMEvent.textDelta({ id: "answer", text: "Final answer" }),
        LLMEvent.textEnd({ id: "answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop", usage: {
          inputTokens: 0, nonCachedInputTokens: 0, outputTokens: 4, reasoningTokens: 0, cacheReadInputTokens: 0,
        } }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "agent:builtin:general" })
      const completed = yield* session.context(sessionID)
      yield* runner.query({ sessionID, force: true, querySource: "agent:builtin:general" })
      expect(yield* session.context(sessionID)).toEqual(completed)
      expect(completed.findLast((message) => message.type === "assistant")).toMatchObject({ finish: "stop" })
      expect(requests).toHaveLength(1)
    }),
  )

  it.effect("loads Claude headless limits from the durable admitted prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Run one durable headless turn",
          execution: { maxTurns: 1, taskBudget: 12_000 },
        }),
        resume: false,
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "durable-once", name: "echo", input: { text: "durable" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.providerOptions?.anthropic).toEqual({ taskBudget: { total: 12_000 } })
      expect(executions).toContain("durable")
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", execution: { maxTurns: 1, taskBudget: 12_000 } },
        { type: "assistant", finish: "tool-calls" },
        {
          type: "synthetic",
          metadata: { modelVisible: false, maxTurnsReached: { maxTurns: 1, turnCount: 2 } },
        },
      ])
    }),
  )

  it.effect("stops after the durable Claude USD budget is reached", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      modelTurnCost = 1
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Use a bounded budget", execution: { maxBudgetUsd: 0.5 } }),
        resume: false,
      })
      response = fragmentFixture("text", "budget-answer", ["Budgeted answer"]).completeEvents
        .map(event => event.type === "step-finish"
          ? LLMEvent.stepFinish({ ...event, usage: { inputTokens: 10, nonCachedInputTokens: 10, outputTokens: 3 } })
          : event)

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect((yield* session.context(sessionID)).at(-1)).toMatchObject({
        type: "synthetic",
        text: "",
        metadata: { modelVisible: false, maxBudgetUsd: 0.5, spent: 1 },
      })
    }),
  )

  it.effect("persists provider retry notices before the turn completes", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Retry once" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "retry-answer" }),
        LLMEvent.textDelta({ id: "retry-answer", text: "Recovered" }),
        LLMEvent.textEnd({ id: "retry-answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      emitRetryNotice = true

      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })

      const row = yield* db
        .select({ data: EventTable.data })
        .from(EventTable)
        .where(eq(EventTable.type, EventV2.versionedType(SessionEvent.Retried.type, 1)))
        .get()
        .pipe(Effect.orDie)
      expect(row?.data).toMatchObject({
        attempt: 1,
        maxRetries: 2,
        delayMs: 0,
        error: { message: "temporary provider failure", statusCode: 529, isRetryable: true },
      })
    }),
  )

  it.effect("falls back after three capacity failures and tombstones the failed streaming attempt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Seed protected thinking" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id: "seed-thinking", providerMetadata: { anthropic: { signature: "seed" } } }),
        LLMEvent.reasoningDelta({ id: "seed-thinking", text: "seed thought" }),
        LLMEvent.reasoningEnd({ id: "seed-thinking", providerMetadata: { anthropic: { signature: "seed" } } }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Use fallback",
          execution: {
            fallbackModel: {
              providerID: ProviderV2.ID.make("fake"),
              id: ModelV2.ID.make("replacement"),
            },
          },
        }),
        resume: false,
      })
      toolExecutionGate = yield* Deferred.make<void>()
      capacityRetryNotices = 2
      responseStreams = [
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.reasoningStart({ id: "failed-thinking", providerMetadata: { anthropic: { signature: "old" } } }),
          LLMEvent.reasoningDelta({ id: "failed-thinking", text: "partial thought" }),
          LLMEvent.reasoningEnd({ id: "failed-thinking", providerMetadata: { anthropic: { signature: "old" } } }),
          LLMEvent.toolCall({ id: "failed-tool", name: "echo", input: { text: "orphan" } }),
          LLMEvent.providerError({ message: "overloaded_error: Overloaded", classification: "capacity" }),
        ]),
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "fallback-answer" }),
          LLMEvent.textDelta({ id: "fallback-answer", text: "Recovered on fallback" }),
          LLMEvent.textEnd({ id: "fallback-answer" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ]),
      ]
      requests.length = 0

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(requests.map((request) => String(request.model.id))).toEqual(["fake-model", "replacement"])
      expect(requests[1]?.querySource).toBe(requests[0]?.querySource)
      expect(requests[1]?.system.slice(0, -1)).toEqual(requests[0]?.system.slice(0, -1))
      expect(requests.map((request) => request.system.at(-1)?.text)).toEqual([
        modelIdentity(model),
        modelIdentity(replacementModel),
      ])
      expect(requests[1]?.tools.map((tool) => tool.name)).toEqual(requests[0]?.tools.map((tool) => tool.name))
      expect(requests[1]?.providerOptions?.openai).toEqual(requests[0]?.providerOptions?.openai)
      expect(
        requests[0]?.messages.some((message) =>
          message.content.some((part) => part.type === "reasoning" && part.providerMetadata !== undefined),
        ),
      ).toBe(true)
      expect(
        requests[1]?.messages.some((message) =>
          message.content.some((part) => "providerMetadata" in part && part.providerMetadata !== undefined),
        ),
      ).toBe(false)
      expect(
        requests[1]?.messages.some((message) =>
          message.content.some((part) => part.type === "tool-call" && part.id === "failed-tool"),
        ),
      ).toBe(false)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Seed protected thinking" },
        { type: "assistant", content: [{ type: "reasoning", text: "seed thought" }] },
        { type: "user", text: "Use fallback" },
        { type: "model-switched", model: { providerID: "fake", id: "replacement" } },
        {
          type: "assistant",
          model: { providerID: "fake", id: "replacement" },
          content: [{ text: "Recovered on fallback" }],
        },
      ])
      expect(activeToolExecutions).toBe(0)
      expect(
        yield* db
          .select({ type: EventTable.type })
          .from(EventTable)
          .where(eq(EventTable.type, EventV2.versionedType(SessionEvent.MessageRemoved.type, 1)))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(1)
    }),
  )

  it.effect("manual model switches reach the provider body when switching away and back", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "reply" }),
        LLMEvent.textDelta({ id: "reply", text: "Done" }),
        LLMEvent.textEnd({ id: "reply" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      for (const id of ["fake-model", "replacement", "fake-model"]) {
        yield* session.switchModel({ sessionID, model: { providerID: ProviderV2.ID.make("fake"), id: ModelV2.ID.make(id) } })
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: `Reply using ${id}` }), resume: false })
        yield* session.resume(sessionID)
      }
      expect(requests.map(request => String(request.model.id))).toEqual(["fake-model", "replacement", "fake-model"])
      const compiled = yield* Effect.forEach(requests, request => LLMClient.prepare(request))
      expect(compiled.map(request => request.body)).toMatchObject([
        { model: "fake-model" }, { model: "replacement" }, { model: "fake-model" },
      ])
    }),
  )

  it.effect("rejects a fallback model equal to the selected main model", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const selected = {
        providerID: ProviderV2.ID.make("fake"),
        id: ModelV2.ID.make("fake-model"),
      }
      yield* session.switchModel({ sessionID, model: selected })

      expect(
        yield* runner
          .query({
            sessionID,
            force: true,
            querySource: "repl_main_thread",
            fallbackModel: selected,
          })
          .pipe(Effect.flip),
      ).toBeInstanceOf(SessionRunnerModel.InvalidFallbackModelError)
      expect(requests).toHaveLength(0)
    }),
  )

  it.effect("attributes query completion and failures only to the inputs and assistant of this query", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const first = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First task" }), resume: false })
      response = fragmentFixture("text", "query-first-final", [" Previous answer\n"]).completeEvents
      const completed = yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" })
      expect(completed).toMatchObject({ reason: "completed", inputIDs: [first.id], text: " Previous answer\n" })
      expect(completed.assistantMessageID).toBeDefined()

      const next = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second task" }), resume: false })
      response = [LLMEvent.providerError({ message: "Provider unavailable" })]
      const failed = yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" })
      expect(failed).toMatchObject({ reason: "failed", inputIDs: [next.id], text: "" })
      expect(failed.assistantMessageID).not.toBe(completed.assistantMessageID)
      expect(failed.messages.some((message) => message.id === completed.assistantMessageID)).toBe(false)
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" }))
        .toEqual({ reason: "no-input", inputIDs: [], messages: [], text: "" })
    }),
  )

  it.effect("does not report an empty provider stop as a completed query", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const input = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Return a result" }), resume: false })
      response = [LLMEvent.stepStart({ index: 0 }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" })]
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" }))
        .toMatchObject({ reason: "empty", inputIDs: [input.id], text: "" })
    }),
  )

  it.effect("reports a query turn limit with its partial output instead of completion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Bounded work" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "query-partial" }),
        LLMEvent.textDelta({ id: "query-partial", text: "Still working" }),
        LLMEvent.textEnd({ id: "query-partial" }),
        LLMEvent.toolCall({ id: "query-limit-tool", name: "echo", input: { text: "work" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ]
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general", maxTurns: 1 }))
        .toMatchObject({ reason: "max-turns", text: "Still working" })
      expect(requests).toHaveLength(1)
    }),
  )

  it.effect("reports promoted inputs rejected by UserPromptSubmit without borrowing an earlier answer", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const input = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Blocked input" }), resume: false })
      runUserPromptSubmitHook = () => Effect.succeed({
        executions: [], additionalContexts: [], blockingErrors: ["blocked"], preventContinuation: true,
      })
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" }))
        .toMatchObject({ reason: "blocked", inputIDs: [input.id], assistantMessageID: undefined, text: "" })
      expect(requests).toHaveLength(0)
    }),
  )

  it.effect("distinguishes query spending and output limits from normal completion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      modelTurnCost = 1
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Bounded spending" }), resume: false })
      response = fragmentFixture("text", "spending-final", ["Partial budget result"]).completeEvents
        .map(event => event.type === "step-finish"
          ? LLMEvent.stepFinish({ ...event, usage: { inputTokens: 10, nonCachedInputTokens: 10, outputTokens: 3 } })
          : event)
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general", maxBudgetUsd: 0.5 }))
        .toMatchObject({ reason: "max-budget", text: "Partial budget result" })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Truncated response" }), resume: false })
      responses = Array.from({ length: 4 }, (_, index) => [
        LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id: `truncated-${index}` }),
        LLMEvent.textDelta({ id: `truncated-${index}`, text: `Partial ${index}` }), LLMEvent.textEnd({ id: `truncated-${index}` }),
        LLMEvent.stepFinish({ index: 0, reason: "length" }), LLMEvent.finish({ reason: "length" }),
      ])
      expect(yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" }))
        .toMatchObject({ reason: "output-limit", text: "Partial 3" })
      expect(requests).toHaveLength(5)
    }),
  )

  it.effect("prepares a fork without execution and restores its exact runtime snapshot for the first request", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const store = yield* SessionStore.Service
      const events = yield* EventV2.Service
      const hooks = yield* Hook.Service
      const lifecycle: string[] = []
      const lifecycleHooks = Hook.Service.of({
        ...hooks,
        subagentStart: () => Effect.sync(() => {
          lifecycle.push("start")
          return { executions: [], additionalContexts: [], blockingErrors: [], preventContinuation: false }
        }),
        subagentStop: () => Effect.sync(() => {
          lifecycle.push("stop")
          return { executions: [], blockingErrors: [], preventContinuation: false, aborted: false }
        }),
      })
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Frozen parent" }), resume: false })
      response = fragmentFixture("text", "prepare-parent-final", ["Parent answer"]).completeEvents
      yield* runner.query({ sessionID, force: false, querySource: "agent:builtin:general" })
      const cached = yield* runner.cacheSafeParams(sessionID)
      const prepared = yield* SessionFork.prepare({
        parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Child input" }),
        cacheSafeParams: {
          ...cached,
          toolUseContext: {
            ...cached.toolUseContext, thinking: { type: "disabled" }, effort: "low",
            contentReplacementState: { seenIds: new Set(["parent-seen"]), replacements: new Map([["parent-replaced", "frozen"]]) },
          },
        },
        querySource: "agent:builtin:general", forkLabel: "prepared-child", useExactTools: false, runStopHooks: false,
      }, runner).pipe(Effect.provideService(Hook.Service, lifecycleHooks))
      expect(requests).toHaveLength(1)
      expect(yield* SessionInput.hasPending(db, prepared.session.id, "steer")).toBe(false)
      expect(yield* store.context(prepared.session.id)).toEqual([])
      expect(yield* store.forkTranscript(prepared.session.id)).toMatchObject({
        useExactTools: false, runtimeOptions: { thinking: { type: "disabled" }, effort: "low" },
        contentReplacementState: { seenIds: ["parent-seen"], replacements: [{ toolUseID: "parent-replaced", replacement: "frozen" }] },
      })
      const input = yield* SessionInput.admit(db, events, {
        id: SessionMessage.ID.create(), sessionID: prepared.session.id, prompt: Prompt.make({ text: "Child input" }), delivery: "steer",
      })
      response = fragmentFixture("text", "prepared-child-final", ["Child answer"]).completeEvents
      const result = yield* runner.query({ ...prepared.queryParams, cacheSafeParams: undefined })
      expect(result).toMatchObject({ reason: "completed", inputIDs: [input.id], text: "Child answer" })
      expect(requests[1]).toMatchObject({ thinking: { type: "disabled" }, effort: "low" })
      expect(userTexts(requests[1]!)).toEqual(["Frozen parent", "Child input"])
      expect(yield* prepared.complete(result)).toBe(false)
      yield* prepared.cleanup
      yield* prepared.cleanup
      expect(clearedSessionHooks.filter((id) => id === prepared.session.id)).toHaveLength(1)
      const snapshot = yield* store.forkTranscript(prepared.session.id)
      const resumed = yield* SessionFork.prepare({
        id: prepared.session.id, resume: true, parent: yield* session.get(sessionID),
        prompt: Prompt.make({ text: "Follow up" }),
        cacheSafeParams: { ...cached, forkContextMessages: [Message.user("New parent history must not be copied")] },
        querySource: "agent:builtin:general", forkLabel: "same-child", useExactTools: false, runStopHooks: false,
      }, runner).pipe(Effect.provideService(Hook.Service, lifecycleHooks))
      expect(resumed.session.id).toBe(prepared.session.id)
      expect(yield* store.forkTranscript(prepared.session.id)).toEqual(snapshot)
      expect(requests).toHaveLength(2)
      yield* SessionInput.admit(db, events, {
        id: SessionMessage.ID.create(), sessionID: resumed.session.id,
        prompt: Prompt.make({ text: "Follow up" }), delivery: "steer",
      })
      response = fragmentFixture("text", "resumed-child-final", ["Updated answer"]).completeEvents
      const updated = yield* runner.query(resumed.queryParams)
      expect(updated).toMatchObject({ reason: "completed", text: "Updated answer" })
      expect(userTexts(requests[2]!)).toEqual(["Frozen parent", "Child input", "Follow up"])
      yield* resumed.complete(updated)
      yield* resumed.cleanup
      expect(lifecycle).toEqual(["start", "stop", "start", "stop"])
      expect(clearedSessionHooks.filter((id) => id === prepared.session.id)).toHaveLength(2)
    }),
  )

  it.effect("retries failed fork cleanup without repeating successful cleanup or retaining its cache", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const hooks = yield* Hook.Service
      const calls: string[] = []
      let reject = true
      const prepared = yield* SessionFork.prepare({
        parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Cleanup test" }),
        cacheSafeParams: yield* runner.cacheSafeParams(sessionID),
        querySource: "agent:builtin:general", forkLabel: "cleanup-test",
      }, { releaseCacheSafeParams: (id) => runner.releaseCacheSafeParams(id).pipe(Effect.tap(() => Effect.sync(() => { calls.push("cache") }))) })
        .pipe(Effect.provideService(Hook.Service, Hook.Service.of({
          ...hooks,
          clearSession: (id) => Effect.suspend(() => {
            calls.push("hooks")
            return reject ? Effect.die("injected cleanup failure") : hooks.clearSession(id)
          }),
        })))
      expect((yield* prepared.cleanup.pipe(Effect.exit))._tag).toBe("Failure")
      expect(calls).toEqual(["hooks", "cache"])
      reject = false
      yield* Effect.all([prepared.cleanup, prepared.cleanup], { concurrency: "unbounded" })
      expect(calls).toEqual(["hooks", "cache", "hooks"])
      expect(requests).toHaveLength(0)
      expect(clearedSessionHooks.filter((id) => id === prepared.session.id)).toHaveLength(1)
    }),
  )

  it.effect("cleans a failed fork preparation without admitting or querying and retains its child identity", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const store = yield* SessionStore.Service
      const { db } = yield* Database.Service
      const id = SessionV2.ID.create()
      const failure = yield* SessionFork.prepare({
        id, parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Never admitted" }),
        cacheSafeParams: yield* runner.cacheSafeParams(sessionID), querySource: "agent:builtin:general", forkLabel: "prepare-failure",
        prepareChild: () => Effect.die("injected preparation failure"),
      }, runner).pipe(Effect.exit)
      expect(failure._tag).toBe("Failure")
      expect(requests).toHaveLength(0)
      expect(yield* store.get(id)).toMatchObject({ parentID: sessionID })
      expect(yield* SessionInput.hasPending(db, id, "steer")).toBe(false)
      expect(clearedSessionHooks.filter((value) => value === id)).toHaveLength(1)
    }),
  )

  it.effect("cleans a prepared fork when durable prompt admission fails before execution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const store = yield* SessionStore.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const id = SessionV2.ID.create()
      const failure = yield* SessionFork.run({
        id, parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Admission fails" }),
        cacheSafeParams: yield* runner.cacheSafeParams(sessionID), querySource: "agent:builtin:general", forkLabel: "admission-failure",
      }, runner).pipe(
        Effect.provideService(EventV2.Service, EventV2.Service.of({
          ...events,
          publish: (definition, data, options) => definition.type === SessionEvent.PromptAdmitted.type
            ? Effect.die("injected admission failure")
            : events.publish(definition, data, options),
        })),
        Effect.exit,
      )
      expect(failure._tag).toBe("Failure")
      expect(requests).toHaveLength(0)
      expect(yield* store.get(id)).toMatchObject({ parentID: sessionID })
      expect(yield* SessionInput.hasPending(db, id, "steer")).toBe(false)
      expect(clearedSessionHooks.filter((value) => value === id)).toHaveLength(1)
    }),
  )

  it.effect("runs a fork through the shared query with a frozen parent prefix and sidechain transcript", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const locations = yield* LocationServiceMap.Service
      // This test enters the real Location map; its key is canonical on Windows.
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
      const runner = yield* SessionRunner.Service.pipe(Effect.provide(locations.get(location)))
      const store = yield* SessionStore.Service
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ directory: location.directory, permission: [{ permission: "echo", pattern: "*", action: "allow" }] })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent prefix" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "parent-answer" }),
        LLMEvent.textDelta({ id: "parent-answer", text: "Parent answer" }),
        LLMEvent.textEnd({ id: "parent-answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "child-answer" }),
        LLMEvent.textDelta({ id: "child-answer", text: "Child answer" }),
        LLMEvent.textEnd({ id: "child-answer" }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "stop",
          usage: {
            inputTokens: 10,
            nonCachedInputTokens: 7,
            outputTokens: 4,
            reasoningTokens: 1,
            cacheReadInputTokens: 3,
          },
        }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      requests.length = 0

      const forked = yield* session.fork({
        parentSessionID: sessionID,
        prompt: Prompt.make({ text: "Child prompt" }),
        cacheSafeParams: {
          ...cacheSafeParams,
          additionalDirectoryContext: {
            additionalDirectories: ["/attached-project"],
            additionalDirectoryInstructions: false,
          },
        },
        querySource: "agent_summary",
        forkLabel: "agent-summary",
        maxTurns: 1,
        skipCacheWrite: true,
      })

      expect(forked.session).toMatchObject({ parentID: sessionID, title: "agent-summary" })
      expect(requests).toHaveLength(1)
      expect(requests[0]?.querySource).toBe("agent_summary")
      expect(requests[0]?.cache).toEqual({ tools: true, system: true })
      expect(userTexts(requests[0]!)).toEqual(["Parent prefix", "Child prompt"])
      expect(messageTexts(requests[0]!, "user")).not.toContain("Parent answer")
      expect(
        requests[0]?.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text === "Parent answer"),
        ),
      ).toBe(true)
      expect(forked.messages).toMatchObject([{ type: "assistant", content: [{ type: "text", text: "Child answer" }] }])
      expect(forked.totalUsage).toEqual({
        cost: 0,
        tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 3, write: 0 } },
      })
      expect(yield* store.permissions(forked.session.id)).toEqual([{ action: "echo", resource: "*", effect: "allow" }])
      expect(yield* store.forkTranscript(forked.session.id)).toMatchObject({
        additionalDirectoryContext: {
          additionalDirectories: ["/attached-project"],
          additionalDirectoryInstructions: false,
        },
      })
      expect((yield* session.context(forked.session.id))[0]).toMatchObject({ type: "user", text: "Child prompt" })
    }),
  )

  for (const cancel of [false, true]) {
    it.effect(`settles tool usage ${cancel ? "without a new snapshot after interruption" : "with a snapshot after completion"}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const captures: number[] = []
      snapshotCapture = Effect.sync(() => { captures.push(Date.now()); return undefined })
      toolExecutionGate = yield* Deferred.make<void>()
      toolExecutionsStarted = yield* Deferred.make<void>()
      toolExecutionsReady = 1
      const streamed = yield* Deferred.make<void>()
      responseStream = Stream.fromIterable([
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "snapshot-tool", name: "echo", input: { text: "Inspection" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls", usage: { inputTokens: 10, nonCachedInputTokens: 10, outputTokens: 3 } }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ]).pipe(Stream.ensuring(Deferred.succeed(streamed, undefined)))
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Inspect project" }), resume: false })
      const running = yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread", maxTurns: 1 }).pipe(Effect.forkChild)
      yield* Deferred.await(streamed)
      yield* Deferred.await(toolExecutionsStarted)
      if (cancel) yield* Fiber.interrupt(running)
      if (!cancel) {
        yield* Deferred.succeed(toolExecutionGate, undefined)
        yield* Fiber.join(running)
      }
      expect(captures).toHaveLength(cancel ? 1 : 2)
      const messages = yield* session.context(sessionID)
      const assistant = messages.find(message => message.type === "assistant")
      expect(assistant?.type === "assistant" ? assistant.tokens : undefined).toMatchObject({ input: 10, output: 3 })
      const tool = assistant?.type === "assistant" ? assistant.content.find(part => part.type === "tool") : undefined
      expect(tool?.type === "tool" ? tool.state.status : undefined).toBe(cancel ? "error" : "completed")
    }))
  }

  for (const testCase of [
    { label: "auto", mode: "auto", expected: "auto" },
    { label: "default", mode: "default", expected: "default" },
    { label: "accept edits", mode: "acceptEdits", expected: "acceptEdits" },
    { label: "bypass", mode: "bypassPermissions", expected: "bypassPermissions" },
    { label: "explicit child mode", mode: "auto", metadata: { permissionMode: "default" }, expected: "default" },
    { label: "explicit child rules", mode: "auto", permissions: [], expected: undefined },
    { label: "memory fork", mode: "auto", querySource: "session_memory", expected: undefined },
    { label: "summary fork", mode: "auto", querySource: "agent_summary", expected: undefined },
    { label: "Static Workflow parent", mode: "auto", parentMetadata: { staticWorkflow: {} }, expected: undefined },
    { label: "Dynamic Workflow parent", mode: "auto", parentMetadata: { dynamicWorkflow: {} }, expected: undefined },
    { label: "Static Workflow child", mode: "auto", metadata: { staticWorkflow: {} }, expected: undefined },
    { label: "Dynamic Workflow child", mode: "auto", metadata: { dynamicWorkflow: {} }, expected: undefined },
  ] as const) {
    it.effect(`ordinary Agent fork permission inheritance: ${testCase.label}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent task" }), resume: false })
      response = fragmentFixture("text", "parent-answer", ["Ready"]).completeEvents
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const parent = yield* store.get(sessionID)
      if (!parent) return yield* Effect.die("Parent missing")
      // The mode may change after the provider turn captured its parent snapshot.
      yield* database.db.update(SessionTable).set({
        metadata: { permissionMode: testCase.mode, ...("parentMetadata" in testCase ? testCase.parentMetadata : {}) },
        permission: [{ permission: "bash", pattern: "*", action: "ask", origin: "mode" }],
      }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      response = fragmentFixture("text", "child-answer", ["Done"]).completeEvents
      const child = yield* SessionFork.run({
        parent,
        prompt: Prompt.make({ text: "Child task" }),
        cacheSafeParams: yield* runner.cacheSafeParams(sessionID),
        querySource: "querySource" in testCase ? testCase.querySource ?? "agent:builtin:general" : "agent:builtin:general",
        forkLabel: "permission-check",
        metadata: "metadata" in testCase ? testCase.metadata : undefined,
        permissions: "permissions" in testCase && testCase.permissions ? [...testCase.permissions] : undefined,
        maxTurns: 1,
      }, runner)
      expect(child.session.metadata?.permissionMode).toBe(testCase.expected)
      expect((yield* store.get(child.session.id))?.metadata?.permissionMode).toBe(testCase.expected)
      expect(yield* store.permissions(child.session.id)).toEqual("permissions" in testCase ? [] : [
        { action: "bash", resource: "*", effect: "ask", origin: "mode" },
      ])
    }))
  }

  it.effect("registers Agent frontmatter hooks for the child lifecycle and clears them after the fork", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      yield* database.db.update(SessionTable).set({ directory: path.resolve("/project") })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      const reviewer = AgentV2.ID.make("reviewer")
      const parent = yield* session.get(sessionID)
      const locations = yield* LocationServiceMap.Service
      const runner = yield* SessionRunner.Service.pipe(Effect.provide(locations.get(parent.location)))
      yield* AgentV2.Service.pipe(
        Effect.flatMap((agents) =>
          agents.transform((draft) =>
            draft.update(reviewer, (agent) => {
              agent.mode = "subagent"
              agent.hooks = {
                Stop: [{ hooks: [{ type: "command", command: "agent-finished" }] }],
                PreCompact: [{ matcher: "manual", hooks: [{ type: "command", command: "agent-pre-compact" }] }],
              }
            }),
          ),
        ),
        Effect.provide(locations.get(parent.location)),
      )
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent prefix" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "parent-answer-agent-hook" }),
        LLMEvent.textDelta({ id: "parent-answer-agent-hook", text: "Parent answer" }),
        LLMEvent.textEnd({ id: "parent-answer-agent-hook" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "child-answer-agent-hook" }),
        LLMEvent.textDelta({ id: "child-answer-agent-hook", text: "Child answer" }),
        LLMEvent.textEnd({ id: "child-answer-agent-hook" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      hookInputs.length = 0
      addedSessionHooks.length = 0
      clearedSessionHooks.length = 0

      const forked = yield* session.fork({
        parentSessionID: sessionID,
        prompt: Prompt.make({ text: "Review this" }),
        cacheSafeParams,
        querySource: "agent:builtin:fork",
        forkLabel: "reviewer",
        agent: reviewer,
      })

      expect(addedSessionHooks).toMatchObject([
        {
          sessionID: forked.session.id,
          event: "SubagentStop",
          hook: { type: "command", command: "agent-finished" },
        },
        {
          sessionID: forked.session.id,
          event: "PreCompact",
          matcher: "manual",
          hook: { type: "command", command: "agent-pre-compact" },
        },
      ])
      expect(hookInputs).toMatchObject([{ sessionID: forked.session.id, stopHookActive: false }])
      expect(clearedSessionHooks).toEqual([forked.session.id])
    }),
  )

  it.effect("materializes an ordinary child agent's own tool pool on its first provider turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const restricted = AgentV2.ID.make("restricted-child-tools")
      const parent = yield* session.get(sessionID)
      const runner = yield* SessionRunner.Service
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) => draft.update(restricted, (agent) => {
        agent.mode = "subagent"
        agent.permissions.push({ action: "echo", resource: "*", effect: "deny" })
      }))
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent context" }), resume: false })
      response = fragmentFixture("text", "parent-child-tools", ["Parent ready"]).completeEvents
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      expect(requests.at(-1)?.tools.map((tool) => tool.name)).toContain("echo")

      response = fragmentFixture("text", "restricted-child-answer", ["Child ready"]).completeEvents
      requests.length = 0
      // Keep the actual fork and query in the same Location as the registered fixture tools.
      const forked = yield* SessionFork.run({
        parent,
        prompt: Prompt.make({ text: "Inspect without echo" }),
        cacheSafeParams,
        querySource: "agent:builtin:restricted-child-tools",
        forkLabel: "restricted child",
        agent: restricted,
        useExactTools: false,
      }, runner)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.tools.map((tool) => tool.name)).not.toContain("echo")
      const store = yield* SessionStore.Service
      expect((yield* store.forkTranscript(forked.session.id))?.agent).toBe(restricted)
    }),
  )

  for (const contextMode of [undefined, "fresh"] as const) {
    it.effect(
      `loads a ${contextMode ?? "legacy fork"} child agent's own memory on first execution and restored continuation`,
      () =>
        Effect.gen(function* () {
          yield* setup
          autoMemoryEnabled = true
          const session = yield* SessionV2.Service
          const runner = yield* SessionRunner.Service
          const filesystem = yield* FSUtil.Service
          const global = yield* Global.Service
          const childAgent = AgentV2.ID.make("memory-child")
          const parent = yield* session.get(sessionID)
          const parentAgent = parent.agent ?? AgentV2.defaultID
          const parentAgents = yield* AgentV2.Service
          yield* parentAgents.transform((draft) => {
            draft.update(parentAgent, (agent) => {
              agent.memory = "user"
            })
            draft.update(childAgent, (agent) => {
              agent.mode = "subagent"
              agent.memory = "user"
              agent.permissions.push({ action: "echo", resource: "*", effect: "deny" })
            })
          })
          const memory = (name: string) =>
            path.join(
              MemoryPaths.agent({
                config: global.config,
                directory: parent.location.directory,
                project: parent.location.directory,
                name,
                scope: "user",
              }),
              "MEMORY.md",
            )
          yield* filesystem.writeWithDirs(memory(parentAgent), "PARENT_ONLY_MEMORY").pipe(Effect.orDie)
          yield* filesystem.writeWithDirs(memory(childAgent), "CHILD_ONLY_MEMORY").pipe(Effect.orDie)
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Prepare delegation" }), resume: false })
          response = fragmentFixture("text", "memory-parent", ["Ready"]).completeEvents
          yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
          yield* runner.drainMemoryExtraction()
          expect(
            requests
              .find((request) => request.querySource === "repl_main_thread")
              ?.system.map((part) => part.text)
              .join("\n"),
          ).toContain("PARENT_ONLY_MEMORY")
          const cached = yield* runner.cacheSafeParams(sessionID)
          requests.length = 0
          response = fragmentFixture("text", "memory-child-answer", ["Reviewed"]).completeEvents
          const forked = yield* SessionFork.run(
            {
              parent,
              prompt: Prompt.make({ text: "Review" }),
              cacheSafeParams: cached,
              querySource: "agent:builtin:memory-child",
              contextMode,
              forkLabel: "memory child",
              agent: childAgent,
              useExactTools: false,
            },
            runner,
          )
          expect(requests[0]?.system.map((part) => part.text).join("\n")).toContain("CHILD_ONLY_MEMORY")
          expect(requests[0]?.system.map((part) => part.text).join("\n")).not.toContain("PARENT_ONLY_MEMORY")
          expect(requests[0]?.tools.map((tool) => tool.name)).not.toContain("echo")
          yield* filesystem.writeWithDirs(memory(childAgent), "RESTORED_CHILD_MEMORY").pipe(Effect.orDie)
          yield* session.prompt({
            sessionID: forked.session.id,
            prompt: Prompt.make({ text: "Continue" }),
            resume: false,
          })
          requests.length = 0
          yield* runner.releaseCacheSafeParams(forked.session.id)
          yield* runner.query({ sessionID: forked.session.id, force: true, querySource: "agent:builtin:memory-child" })
          expect(requests[0]?.system.map((part) => part.text).join("\n")).toContain("RESTORED_CHILD_MEMORY")
          expect(requests[0]?.system.map((part) => part.text).join("\n")).not.toContain("PARENT_ONLY_MEMORY")
        }),
    )
  }

  it.effect("reruns a teammate through the real Runner after Claude TeammateIdle feedback", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent context" }), resume: false })
      response = fragmentFixture("text", "text-teammate-parent", ["Parent ready"]).completeEvents
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-teammate-first" }),
          LLMEvent.textDelta({ id: "text-teammate-first", text: "First attempt" }),
          LLMEvent.textEnd({ id: "text-teammate-first" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop", usage: {
            inputTokens: 1_000, nonCachedInputTokens: 300, outputTokens: 100, reasoningTokens: 20,
            cacheReadInputTokens: 600, cacheWriteInputTokens: 100,
          } }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-teammate-second" }),
          LLMEvent.textDelta({ id: "text-teammate-second", text: "Second attempt" }),
          LLMEvent.textEnd({ id: "text-teammate-second" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop", usage: {
            inputTokens: 1_500, nonCachedInputTokens: 400, outputTokens: 80, reasoningTokens: 10,
            cacheReadInputTokens: 900, cacheWriteInputTokens: 200,
          } }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      requests.length = 0
      const sessionStatuses: Array<{ sessionID: string; type: SessionStatusEvent.Info["type"] }> = []
      const events = yield* EventV2.Service
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type !== SessionStatusEvent.Status.type) return
          const data = event.data as typeof SessionStatusEvent.Status.data.Type
          sessionStatuses.push({ sessionID: data.sessionID, type: data.status.type })
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      let idleRuns = 0
      runTeammateIdleHook = () =>
        Effect.sync(() => ++idleRuns).pipe(
          Effect.map((run) =>
            run === 1
              ? { executions: [], blockingErrors: ["Finish the remaining teammate work"] }
              : { executions: [], blockingErrors: [] },
          ),
        )
      const teams = yield* TeamStore.Service
      yield* teams.create({ name: "review", leadAgentId: "team-lead@review", leadSessionID: sessionID,
        leadAgentType: "team-lead", cwd: "/project" })
      yield* Effect.addFinalizer(() => Effect.gen(function* () {
        const team = yield* teams.get("review")
        yield* Effect.forEach(team?.members ?? [], (member) => teams.setMemberStatus({ teamName: "review", agentId: member.agentId, status: "stopped" }))
        yield* teams.delete("review")
      }))

      const forked = yield* SessionFork.run(
        {
          parent: yield* session.get(sessionID),
          prompt: Prompt.make({ text: "Complete assigned work" }),
          teamMemberName: "worker",
          teamMember: true,
          cacheSafeParams,
          querySource: "agent:builtin:general",
          forkLabel: "worker",
          agent: AgentV2.ID.make("general"),
          runStopHooks: false,
        },
        runner,
      )

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[1]!).join("\n")).toContain(
        "TeammateIdle hook feedback:\nFinish the remaining teammate work",
      )
      expect(teammateIdleHookInputs).toMatchObject([
        { sessionID: forked.session.id, teammateName: "worker", teamName: "review" },
        { sessionID: forked.session.id, teammateName: "worker", teamName: "review" },
      ])
      expect(sessionStatuses).toEqual([
        { sessionID: forked.session.id, type: "busy" },
        { sessionID: forked.session.id, type: "idle" },
      ])
      expect(forked.totalUsage.tokens).toEqual({
        input: 400,
        output: 150,
        reasoning: 30,
        cache: { read: 900, write: 200 },
      })
      expect(
        forked.messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        ),
      ).toEqual(["First attempt", "Second attempt"])
      expect((yield* teams.get("review"))?.members.find((member) => member.sessionID === forked.session.id))
        .toMatchObject({ name: "worker", agentId: "worker@review" })
    }),
  )

  it.effect("a stopped fork query is not restarted by SubagentStop feedback", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const runner = yield* SessionRunner.Service
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent context" }), resume: false })
    response = fragmentFixture("text", "fork-stop-parent", ["Ready"]).completeEvents
    yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
    const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
    runPreToolHook = () => Effect.succeed({ executions: [], blockingErrors: [], additionalContexts: [], preventContinuation: true, stopReason: "Stop this fork" })
    let stops = 0
    runStopHook = () => Effect.succeed({ executions: [], blockingErrors: ++stops === 1 ? ["Continue the fork"] : [], preventContinuation: false, aborted: false })
    requests.length = 0
    responses = [
      [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "fork-stop-tool", name: "echo", input: { text: "Blocked" } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
      fragmentFixture("text", "fork-stop-unwanted", ["Should not run"]).completeEvents,
    ]
    const forked = yield* SessionFork.run({ parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Try a tool" }), cacheSafeParams, querySource: "agent:builtin:general", forkLabel: "stop-probe", runStopHooks: false }, runner)
    expect(requests).toHaveLength(1)
    expect(forked.messages.some(message => message.type === "synthetic" && message.text.includes("Continue the fork"))).toBeFalse()
  }))

  it.effect("TeammateIdle stop takes precedence over feedback from another hook", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const runner = yield* SessionRunner.Service
    const teams = yield* TeamStore.Service
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent context" }), resume: false })
    response = fragmentFixture("text", "idle-stop-parent", ["Ready"]).completeEvents
    yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
    const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
    yield* teams.create({ name: "idle-stop-review", leadAgentId: "lead@idle-stop-review", leadSessionID: sessionID, leadAgentType: "general", cwd: "/project" })
    yield* Effect.addFinalizer(() => Effect.gen(function* () {
      const team = yield* teams.get("idle-stop-review")
      yield* Effect.forEach(team?.members ?? [], member => teams.setMemberStatus({ teamName: "idle-stop-review", agentId: member.agentId, status: "stopped" }))
      yield* teams.delete("idle-stop-review")
    }))
    let calls = 0
    runTeammateIdleHook = () => Effect.sync(() => ++calls).pipe(Effect.map(call => call === 1 ? {
      executions: [{ command: "stop-teammate", outcome: "success" as const, stdout: "", stderr: "", exitCode: 0, durationMs: 1, preventContinuation: true, stopReason: "Teammate must stop" }],
      blockingErrors: ["Another hook asks to continue"],
    } : { executions: [], blockingErrors: [] }))
    requests.length = 0
    responses = [
      fragmentFixture("text", "idle-stop-first", ["Finished"]).completeEvents,
      fragmentFixture("text", "idle-stop-unwanted", ["Should not run"]).completeEvents,
    ]
    const forked = yield* SessionFork.run({
      parent: yield* session.get(sessionID), prompt: Prompt.make({ text: "Complete assigned work" }), cacheSafeParams,
      teamMember: true, teamMemberName: "worker", querySource: "agent:builtin:general", forkLabel: "worker", agent: AgentV2.ID.make("general"), runStopHooks: false,
    }, runner)
    expect(requests).toHaveLength(1)
    expect(calls).toBe(1)
    expect(JSON.stringify(yield* session.context(forked.session.id))).toContain("Teammate must stop")
  }))

  it.effect(
    "restores a completed fork from its durable sidechain transcript without duplicating the parent prefix",
    () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        const runner = yield* SessionRunner.Service
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent prefix" }), resume: false })
        responses = [
          [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "parent-call", name: "echo", input: { text: "parent-result" } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
            LLMEvent.finish({ reason: "tool-calls" }),
          ],
          [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.textStart({ id: "parent-answer" }),
            LLMEvent.textDelta({ id: "parent-answer", text: "Parent answer" }),
            LLMEvent.textEnd({ id: "parent-answer" }),
            LLMEvent.stepFinish({ index: 0, reason: "stop" }),
            LLMEvent.finish({ reason: "stop" }),
          ],
        ]
        yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
        const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
        responses = [
          [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.textStart({ id: "child-answer" }),
            LLMEvent.textDelta({ id: "child-answer", text: "Child answer" }),
            LLMEvent.textEnd({ id: "child-answer" }),
            LLMEvent.stepFinish({ index: 0, reason: "stop" }),
            LLMEvent.finish({ reason: "stop" }),
          ],
        ]
        requests.length = 0
        const forked = yield* SessionFork.run({
          parent: yield* session.get(sessionID),
          prompt: Prompt.make({ text: "Child prompt" }),
          cacheSafeParams,
          querySource: "agent:builtin:fork",
          forkLabel: "fork",
        }, runner)
        const initial = requests[0]!
        expect(userTexts(initial)).toEqual(["Parent prefix", "Child prompt"])
        expect(
          initial.messages
            .flatMap((message) => message.content)
            .filter((part) => part.type === "tool-result" && part.id === "parent-call"),
        ).toHaveLength(1)

        yield* runner.releaseCacheSafeParams(forked.session.id)
        yield* replaySessionProjection(forked.session.id, true)
        yield* session.prompt({
          sessionID: forked.session.id,
          prompt: Prompt.make({ text: "Continue child" }),
          resume: false,
        })
        responses = [
          [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.textStart({ id: "resumed-answer" }),
            LLMEvent.textDelta({ id: "resumed-answer", text: "Resumed answer" }),
            LLMEvent.textEnd({ id: "resumed-answer" }),
            LLMEvent.stepFinish({ index: 0, reason: "stop" }),
            LLMEvent.finish({ reason: "stop" }),
          ],
        ]
        requests.length = 0
        yield* session.resume(forked.session.id)

        expect(requests).toHaveLength(1)
        expect(userTexts(requests[0]!)).toEqual(["Parent prefix", "Child prompt", "Continue child"])
        expect(
          requests[0]!.messages
            .flatMap((message) => message.content)
            .filter((part) => part.type === "tool-call" && part.id === "parent-call"),
        ).toHaveLength(1)
        expect(
          requests[0]!.messages
            .flatMap((message) => message.content)
            .filter((part) => part.type === "tool-result" && part.id === "parent-call"),
        ).toHaveLength(1)
        expect(requests[0]!.system).toEqual(initial.system)
        expect(requests[0]!.tools).toEqual(initial.tools)
      }),
  )

  it.effect("restores inherited tool-result replacement decisions from a durable fork transcript", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const stop = (id: string) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        LLMEvent.textDelta({ id, text: "done" }),
        LLMEvent.textEnd({ id }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Parent with large tool results" }),
        resume: false,
      })
      const large = "x".repeat(45_000)
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          ...Array.from({ length: 5 }, (_, index) =>
            LLMEvent.toolCall({ id: `fork-budget-${index}`, name: "echo", input: { text: large } }),
          ),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        stop("parent-after-budget"),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      const replacement = cacheSafeParams.toolUseContext.contentReplacementState?.replacements.get("fork-budget-0")
      expect(replacement).toBeDefined()

      responses = [stop("fork-after-budget")]
      const forked = yield* SessionFork.run({
        parent: yield* session.get(sessionID),
        prompt: Prompt.make({ text: "Child prompt" }),
        cacheSafeParams,
        querySource: "agent:builtin:fork",
        forkLabel: "fork",
      }, runner)
      yield* runner.releaseCacheSafeParams(forked.session.id)
      yield* replaySessionProjection(forked.session.id, true)
      yield* session.prompt({
        sessionID: forked.session.id,
        prompt: Prompt.make({ text: "Continue child" }),
        resume: false,
      })
      responses = [stop("fork-resumed-after-budget")]
      requests.length = 0
      yield* session.resume(forked.session.id)

      expect(
        requests[0]!.messages
          .flatMap((message) => message.content)
          .flatMap((part) =>
            part.type === "tool-result" && part.id === "fork-budget-0" && part.result.type === "text"
              ? [part.result.value]
              : [],
          ),
      ).toEqual([replacement])
    }),
  )

  it.effect("compacts the full inherited fork transcript and resumes after its compact boundary", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const stop = (id: string, text: string) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        LLMEvent.textDelta({ id, text }),
        LLMEvent.textEnd({ id }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      const parentText = "Parent inherited context ".repeat(300)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: parentText }), resume: false })
      response = stop("parent-before-fork-compact", "Parent answer")
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const parentCacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      const cacheSafeParams = {
        ...parentCacheSafeParams,
        toolUseContext: {
          ...parentCacheSafeParams.toolUseContext,
          model: compactModel,
        },
      }
      currentModel = compactModel
      responses = [
        stop("fork-compact-summary", "## Objective\n- Preserve inherited fork work"),
        stop("fork-after-compact", "Child answer after compact"),
      ]
      requests.length = 0
      const forked = yield* SessionFork.run({
        parent: yield* session.get(sessionID),
        prompt: Prompt.make({ text: "Child prompt after inherited context" }),
        cacheSafeParams,
        querySource: "agent:builtin:fork",
        forkLabel: "fork",
      }, runner)

      expect(requests.map((request) => request.querySource)).toEqual(["compact", "agent:builtin:fork"])
      expect(userTexts(requests[0]!)[0]).toContain("Parent inherited context")
      expect(userTexts(requests[0]!).at(-1)).toContain("## Goal")
      expect(userTexts(requests.at(-1)!).join("\n")).toContain("Preserve inherited fork work")
      expect(userTexts(requests.at(-1)!).join("\n")).not.toContain(parentText)
      expect(requests.at(-1)!.system.map(part => part.text)).not.toContain(TaskNotification.reportingGuidance)

      yield* runner.releaseCacheSafeParams(forked.session.id)
      yield* replaySessionProjection(forked.session.id, true)
      yield* session.prompt({
        sessionID: forked.session.id,
        prompt: Prompt.make({ text: "Continue after fork compact" }),
        resume: false,
      })
      responses = [stop("fork-resume-after-compact", "Resumed after compact")]
      requests.length = 0
      yield* session.resume(forked.session.id)

      expect(userTexts(requests[0]!).join("\n")).toContain("Preserve inherited fork work")
      expect(userTexts(requests[0]!).join("\n")).not.toContain(parentText)
    }),
  )

  it.effect("applies the Claude fork canUseTool gate without changing the cached tool prefix", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent" }), resume: false })
      response = []
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      const parentTools = requests.at(-1)!.tools
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "denied-call", name: "echo", input: { text: "must-not-run" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "after-denial" }),
          LLMEvent.textDelta({ id: "after-denial", text: "Handled denial" }),
          LLMEvent.textEnd({ id: "after-denial" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      requests.length = 0
      const checked: Array<{ readonly name: string; readonly input: unknown }> = []
      const streamed: SessionMessage.Message[] = []

      const forked = yield* SessionFork.run({
        parent: yield* session.get(sessionID),
        prompt: Prompt.make({ text: "Summarize without tools" }),
        cacheSafeParams,
        querySource: "agent_summary",
        forkLabel: "agent-summary",
        canUseTool: (tool, input) =>
          Effect.sync(() => {
            checked.push({ name: tool.name, input })
            return { behavior: "deny" as const, message: "No tools needed for summary" }
          }),
        onMessage: (message) => Effect.sync(() => streamed.push(message)),
      }, runner)

      expect(requests).toHaveLength(2)
      expect(requests[0]!.tools).toEqual(parentTools)
      expect(checked).toEqual([{ name: "echo", input: { text: "must-not-run" } }])
      expect(executions).not.toContain("must-not-run")
      expect(streamed.map((message) => message.id)).toEqual(forked.messages.map((message) => message.id))
      expect(streamed.some((message) => message.type === "user")).toBe(false)
      expect(forked.messages).toMatchObject([
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "denied-call",
              name: "echo",
              state: {
                status: "error",
                result: { type: "error", value: "No tools needed for summary" },
              },
            },
          ],
        },
        { type: "assistant", content: [{ type: "text", text: "Handled denial" }] },
      ])
    }),
  )

  it.effect("removes the isolated sidechain after a skipTranscript fork returns its output", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent" }), resume: false })
      response = []
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const cacheSafeParams = yield* runner.cacheSafeParams(sessionID)
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "ephemeral-answer" }),
        LLMEvent.textDelta({ id: "ephemeral-answer", text: "Ephemeral answer" }),
        LLMEvent.textEnd({ id: "ephemeral-answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]

      const forked = yield* SessionFork.run({
        parent: yield* session.get(sessionID),
        prompt: Prompt.make({ text: "Do ephemeral work" }),
        cacheSafeParams,
        querySource: "agent_summary",
        forkLabel: "ephemeral",
        maxTurns: 1,
        skipTranscript: true,
      }, runner)

      expect(forked.messages).toMatchObject([
        { type: "assistant", content: [{ type: "text", text: "Ephemeral answer" }] },
      ])
      expect((yield* session.list()).map((item) => item.id)).not.toContain(forked.session.id)
      expect(yield* session.get(forked.session.id).pipe(Effect.flip)).toBeInstanceOf(SessionV2.NotFoundError)
    }),
  )

  it.effect("runs Claude memory extraction through a cache-safe V2 fork without recursive hooks or transcript", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Remember that concise answers are preferred" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "memory-parent", ["Understood"]).completeEvents,
        fragmentFixture("text", "memory-extractor", ["No durable update needed"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(2)
      const waitForCleanup = (remaining = 10_000): Effect.Effect<void> =>
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, sessionID))
          .all()
          .pipe(
            Effect.orDie,
            Effect.flatMap((children) => {
              if (children.length === 0) return Effect.void
              if (remaining <= 0) return Effect.die("Timed out waiting for memory fork cleanup")
              return Effect.yieldNow.pipe(Effect.andThen(waitForCleanup(remaining - 1)))
            }),
          )
      yield* waitForCleanup()

      expect(requests).toHaveLength(2)
      expect(requests[1]?.querySource).toBe("extract_memories")
      expect(requests[1]?.system).toEqual(requests[0]?.system)
      expect(requests[1]?.tools).toEqual(requests[0]?.tools)
      expect(requests[1]?.thinking).toEqual(requests[0]?.thinking)
      expect(userTexts(requests[1]!)[0]).toBe("Remember that concise answers are preferred")
      expect(userTexts(requests[1]!).at(-1)).toStartWith("You are now acting as the memory extraction subagent.")
      expect(
        requests[1]?.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text === "Understood"),
        ),
      ).toBe(true)
      expect(hookInputs).toHaveLength(1)
    }),
  )

  it.effect("drains in-flight Claude memory extraction after headless output without delaying the main response", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const drainDone = yield* Deferred.make<void>()
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()
      streamGateQuerySource = "extract_memories"
      responses = [
        fragmentFixture("text", "drain-parent", ["Main response"]).completeEvents,
        fragmentFixture("text", "drain-memory", ["Extraction complete"]).completeEvents,
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Remember this after printing the response" }),
        resume: false,
      })

      yield* session.resume(sessionID)
      yield* Deferred.await(streamStarted)
      yield* runner
        .drainMemoryExtraction()
        .pipe(Effect.ensuring(Deferred.succeed(drainDone, undefined)), Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(drainDone)).toBeFalse()

      yield* Deferred.succeed(streamGate, undefined)
      yield* Deferred.await(drainDone)
      expect(requests.map((request) => request.querySource)).toEqual(["repl_main_thread", "extract_memories"])
    }),
  )

  it.effect("runs Claude Session Memory at its post-sampling thresholds through a durable V2 fork", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Continue the long-running implementation" }),
        resume: false,
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "session-memory-parent" }),
          LLMEvent.textDelta({ id: "session-memory-parent", text: "Completed this stage" }),
          LLMEvent.textEnd({ id: "session-memory-parent" }),
          LLMEvent.stepFinish({
            index: 0,
            reason: "stop",
            usage: {
              inputTokens: 11_000,
              nonCachedInputTokens: 11_000,
              outputTokens: 50,
              reasoningTokens: 0,
              cacheReadInputTokens: 0,
            },
          }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        fragmentFixture("text", "session-memory-child", ["Notes are current"]).completeEvents,
        fragmentFixture("text", "auto-memory-child", ["No durable memories needed"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(3)
      const waitForChildren = (remaining = 10_000): Effect.Effect<ReadonlyArray<{ id: string; title: string }>> =>
        db
          .select({ id: SessionTable.id, title: SessionTable.title })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, sessionID))
          .all()
          .pipe(
            Effect.orDie,
            Effect.flatMap((children) => {
              if (children.length === 1) return Effect.succeed(children)
              if (remaining <= 0) return Effect.die("Timed out waiting for memory child settlement")
              return Effect.yieldNow.pipe(Effect.andThen(waitForChildren(remaining - 1)))
            }),
          )
      const children = yield* waitForChildren()
      const memoryRequest = requests.find((request) => request.querySource === "session_memory")

      expect(memoryRequest).toBeDefined()
      expect(memoryRequest?.system).toEqual(requests[0]?.system)
      expect(memoryRequest?.tools).toEqual(requests[0]?.tools)
      expect(userTexts(memoryRequest!).at(-1)).toStartWith(
        "IMPORTANT: This message and these instructions are NOT part of the actual user conversation.",
      )
      expect(userTexts(memoryRequest!).at(-1)).toContain("Your ONLY task is to use the Edit tool")
      expect(children).toMatchObject([{ title: "session_memory" }])
      expect(hookInputs).toHaveLength(1)
    }),
  )

  it.effect("skips Claude memory extraction when the main turn already writes an auto-memory file", () =>
    Effect.gen(function* () {
      yield* setup
      yield* registerMemoryWrite
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const target = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), "feedback_concise.md")
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Remember this preference directly" }),
        resume: false,
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "direct-memory-write",
            name: "write",
            input: { path: target, content: "Concise answers are preferred." },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "direct-memory-final", ["Remembered"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })

      expect(requests).toHaveLength(2)
      expect(requests.every((request) => request.querySource === "repl_main_thread")).toBe(true)
    }),
  )

  it.effect("coalesces concurrent Claude memory extraction into one trailing V2 fork", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()
      streamGateQuerySource = "extract_memories"
      responses = [
        fragmentFixture("text", "coalesce-parent-one", ["First answer"]).completeEvents,
        fragmentFixture("text", "coalesce-memory-one", ["First extraction"]).completeEvents,
        fragmentFixture("text", "coalesce-parent-two", ["Second answer"]).completeEvents,
        fragmentFixture("text", "coalesce-memory-two", ["Trailing extraction"]).completeEvents,
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First preference" }),
        resume: false,
      })
      yield* session.resume(sessionID)
      yield* Deferred.await(streamStarted)

      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second preference" }),
        resume: false,
      })
      yield* session.resume(sessionID)
      yield* waitForRequestCount(3)
      yield* Deferred.succeed(streamGate, undefined)
      yield* waitForRequestCount(4)
      const { db } = yield* Database.Service
      const waitForCleanup = (remaining = 10_000): Effect.Effect<void> =>
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, sessionID))
          .all()
          .pipe(
            Effect.orDie,
            Effect.flatMap((children) => {
              if (children.length === 0) return Effect.void
              if (remaining <= 0) return Effect.die("Timed out waiting for coalesced memory forks")
              return Effect.yieldNow.pipe(Effect.andThen(waitForCleanup(remaining - 1)))
            }),
          )
      yield* waitForCleanup()

      const memoryRequests = requests.filter((request) => request.querySource === "extract_memories")
      expect(memoryRequests).toHaveLength(2)
      expect(userTexts(memoryRequests[0]!).at(-1)).toContain("most recent ~2 messages")
      expect(userTexts(memoryRequests[1]!).at(-1)).toContain("most recent ~2 messages")
      expect(userTexts(memoryRequests[1]!)).toContain("Second preference")
      expect(hookInputs).toHaveLength(2)
    }),
  )

  it.effect("projects Claude memory-saved paths durably from the extraction sidechain", () =>
    Effect.gen(function* () {
      yield* setup
      yield* registerMemoryWrite
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const target = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), "feedback_testing.md")
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Testing feedback worth remembering" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "saved-path-parent", ["Acknowledged"]).completeEvents,
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "saved-path-write",
            name: "write",
            input: { path: target, content: "Prefer implementation-backed tests." },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "saved-path-child-final", ["Saved"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(3)
      const waitForSaved = (remaining = 10_000): Effect.Effect<SessionMessage.Synthetic> =>
        session.context(sessionID).pipe(
          Effect.orDie,
          Effect.flatMap((messages) => {
            const saved = messages.find(
              (message): message is SessionMessage.Synthetic =>
                message.type === "synthetic" && Array.isArray(message.metadata?.["memorySavedPaths"]),
            )
            if (saved) return Effect.succeed(saved)
            if (remaining <= 0) return Effect.die("Timed out waiting for durable memory-saved message")
            return Effect.yieldNow.pipe(Effect.andThen(waitForSaved(remaining - 1)))
          }),
        )
      const saved = yield* waitForSaved()

      expect(saved.text).toBe("Saved 1 memory")
      expect(saved.metadata?.["memorySavedPaths"]).toEqual([target])
      expect(saved.metadata?.["modelVisible"]).toBe(false)
      const filesystem = yield* FSUtil.Service
      expect(yield* filesystem.readFileString(target)).toBe("Prefer implementation-backed tests.")
    }),
  )

  it.effect("does not report saved memory when extraction writes are denied", () =>
    Effect.gen(function* () {
      yield* setup
      yield* registerMemoryWrite
      autoMemoryEnabled = true
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        write: Tool.make({
          description: "Review write boundary",
          input: Schema.Struct({ path: Schema.String, content: Schema.String }),
          output: Schema.Struct({}),
          execute: () => Effect.die("Denied writes must not execute"),
        }),
      })
      const session = yield* SessionV2.Service
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const target = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), "..", "review-outside.md")
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Testing feedback worth remembering" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "saved-path-parent", ["Acknowledged"]).completeEvents,
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "saved-path-write",
            name: "write",
            input: { path: target, content: "Prefer implementation-backed tests." },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "saved-path-child-final", ["Saved"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(3)
      const runner = yield* SessionRunner.Service
      yield* runner.drainMemoryExtraction()
      const messages = yield* session.context(sessionID)
      const saved = messages.find((message) => message.type === "synthetic" && message.metadata?.memorySavedPaths)
      expect(saved).toBeUndefined()
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain("are allowed")
      expect(yield* Effect.promise(() => Bun.file(target).exists())).toBe(false)
    }),
  )

  it.effect("runs Claude auto-dream after the local time and session gates", () =>
    Effect.gen(function* () {
      yield* setup
      yield* registerMemoryWrite
      autoMemoryEnabled = true
      autoDreamEnabled = true
      const events = yield* EventV2.Service
      const lifecycle: string[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type !== SessionV1.Event.Created.type && event.type !== SessionV1.Event.Updated.type) return
          const metadata = (event.data as typeof SessionV1.Event.Updated.data.Type).info.metadata?.memoryDream
          if (typeof metadata !== "object" || metadata === null || !("status" in metadata)) return
          if (typeof metadata.status === "string") lifecycle.push(metadata.status)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      for (const suffix of ["one", "two", "three", "four", "five"])
        yield* insertSession(SessionV2.ID.make(`ses_dream_${suffix}`))
      const session = yield* SessionV2.Service
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const target = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), "dream_testing.md")
      const jobs = yield* BackgroundJob.Service
      const existingDreamJobs = new Set(
        (yield* jobs.list()).filter((item) => item.type === "dream").map((item) => item.id),
      )
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Finish this turn and consolidate memory if due" }),
        resume: false,
      })
      responses = [
        fragmentFixture("text", "dream-parent", ["Done"]).completeEvents,
        fragmentFixture("text", "dream-extraction", ["No new memory"]).completeEvents,
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "dream-write",
            name: "write",
            input: { path: target, content: "Prefer implementation-backed tests." },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "dream-child", ["Consolidated testing memory"]).completeEvents,
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(4)
      const dream = requests.find((request) => request.querySource === "auto_dream")
      const job = yield* waitForDreamJob(jobs, (item) => !existingDreamJobs.has(item.id) && item.status !== "running")
      const { db } = yield* Database.Service
      const waitForCleanup = (remaining = 10_000): Effect.Effect<void> =>
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, sessionID))
          .all()
          .pipe(
            Effect.orDie,
            Effect.flatMap((children) => {
              if (children.length === 0) return Effect.void
              if (remaining <= 0) return Effect.die("Timed out waiting for auto-dream cleanup")
              return Effect.yieldNow.pipe(Effect.andThen(waitForCleanup(remaining - 1)))
            }),
          )
      yield* waitForCleanup()

      expect(dream).toBeDefined()
      expect(userTexts(dream!).at(-1)).toStartWith("# Dream: Memory Consolidation")
      expect(userTexts(dream!).at(-1)).toContain("## Phase 4 — Prune and index")
      expect(userTexts(dream!).at(-1)).toContain("Sessions since last consolidation (5)")
      expect(dream?.system).toEqual(requests[0]?.system)
      expect(dream?.tools).toEqual(requests[0]?.tools)
      expect(job).toMatchObject({
        status: "completed",
        metadata: { parentSessionId: sessionID, sessionId: job.id, background: true },
      })
      expect(lifecycle).toEqual(["running", "completed"])
      expect(
        (yield* session.context(sessionID)).find(
          (message) => message.type === "synthetic" && message.metadata?.memorySavedVerb === "Improved",
        ),
      ).toMatchObject({ metadata: { memorySavedPaths: [target] } })
      expect(hookInputs).toHaveLength(1)
    }),
  )

  it.effect("marks a failed Claude auto-dream and rolls back a newly acquired consolidation lock", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      autoDreamEnabled = true
      const events = yield* EventV2.Service
      const lifecycle: string[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type !== SessionV1.Event.Created.type && event.type !== SessionV1.Event.Updated.type) return
          const metadata = (event.data as typeof SessionV1.Event.Updated.data.Type).info.metadata?.memoryDream
          if (typeof metadata !== "object" || metadata === null || !("status" in metadata)) return
          if (typeof metadata.status === "string") lifecycle.push(metadata.status)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      for (const suffix of ["one", "two", "three", "four", "five"])
        yield* insertSession(SessionV2.ID.make(`ses_dream_failure_${suffix}`))
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const lockPath = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), ".consolidate-lock")
      const jobs = yield* BackgroundJob.Service
      const existingDreamJobs = new Set(
        (yield* jobs.list()).filter((item) => item.type === "dream").map((item) => item.id),
      )
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fail this due consolidation" }),
        resume: false,
      })
      responseStreams = [
        Stream.fromIterable(fragmentFixture("text", "dream-failure-parent", ["Done"]).completeEvents),
        Stream.fromIterable(fragmentFixture("text", "dream-failure-extraction", ["No new memory"]).completeEvents),
        Stream.fail(providerUnavailable()),
      ]

      yield* session.resume(sessionID)
      yield* waitForRequestCount(3)
      const job = yield* waitForDreamJob(jobs, (item) => !existingDreamJobs.has(item.id) && item.status !== "running")

      expect(job).toMatchObject({ status: "completed", output: "Memory consolidation failed" })
      expect(lifecycle).toEqual(["running", "failed"])
      expect(yield* (yield* FSUtil.Service).existsSafe(lockPath)).toBe(false)
    }),
  )

  it.effect("kills Claude auto-dream from its child Session and restores the prior consolidation timestamp", () =>
    Effect.gen(function* () {
      yield* setup
      autoMemoryEnabled = true
      autoDreamEnabled = true
      const events = yield* EventV2.Service
      const lifecycle: string[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type !== SessionV1.Event.Created.type && event.type !== SessionV1.Event.Updated.type) return
          const metadata = (event.data as typeof SessionV1.Event.Updated.data.Type).info.metadata?.memoryDream
          if (typeof metadata !== "object" || metadata === null || !("status" in metadata)) return
          if (typeof metadata.status === "string") lifecycle.push(metadata.status)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      for (const suffix of ["one", "two", "three", "four", "five"])
        yield* insertSession(SessionV2.ID.make(`ses_dream_kill_${suffix}`))
      const resolved = yield* InstructionContext.resolvePaths({
        fs: yield* FSUtil.Service,
        config: yield* Config.Service,
        global: yield* Global.Service,
        location: yield* Location.Service,
      })
      const filesystem = yield* FSUtil.Service
      const lockPath = path.join(path.dirname(resolved.resolvedAutoMemoryPath!), ".consolidate-lock")
      const priorMtime = Date.now() - 48 * 60 * 60 * 1_000
      yield* filesystem.writeWithDirs(lockPath, "").pipe(Effect.orDie)
      yield* filesystem.utimes(lockPath, new Date(priorMtime), new Date(priorMtime)).pipe(Effect.orDie)
      const jobs = yield* BackgroundJob.Service
      const existingDreamJobs = new Set(
        (yield* jobs.list()).filter((item) => item.type === "dream").map((item) => item.id),
      )
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()
      streamGateQuerySource = "auto_dream"
      responses = [
        fragmentFixture("text", "dream-kill-parent", ["Done"]).completeEvents,
        fragmentFixture("text", "dream-kill-extraction", ["No new memory"]).completeEvents,
        fragmentFixture("text", "dream-kill-child", ["Should not complete"]).completeEvents,
      ]
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Start and then stop consolidation" }),
        resume: false,
      })

      yield* session.resume(sessionID)
      yield* Deferred.await(streamStarted)
      const running = yield* waitForDreamJob(
        jobs,
        (item) => !existingDreamJobs.has(item.id) && item.status === "running",
      )
      yield* session.interrupt(SessionV2.ID.make(running.id))
      const killed = yield* waitForDreamJob(jobs, (item) => item.id === running.id && item.status === "cancelled")
      const lockInfo = yield* filesystem.stat(lockPath).pipe(Effect.orDie)

      expect(killed.status).toBe("cancelled")
      expect(lifecycle).toEqual(["running", "killed"])
      expect(Math.abs(Option.getOrElse(lockInfo.mtime, () => new Date(0)).getTime() - priorMtime)).toBeLessThan(2_000)
      expect(yield* filesystem.readFileString(lockPath).pipe(Effect.orDie)).toBe("")
    }),
  )

  it.effect("answers a side question through the shared Claude query without changing the parent transcript", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const locations = yield* LocationServiceMap.Service
      const database = yield* Database.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
      yield* database.db
        .update(SessionTable)
        .set({ directory: location.directory })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const runner = yield* SessionRunner.Service.pipe(Effect.provide(locations.get(location)))
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Parent context" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "parent-answer" }),
        LLMEvent.textDelta({ id: "parent-answer", text: "Parent answer" }),
        LLMEvent.textEnd({ id: "parent-answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const before = yield* session.context(sessionID)
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "side-answer" }),
        LLMEvent.textDelta({ id: "side-answer", text: "Side answer" }),
        LLMEvent.textEnd({ id: "side-answer" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      requests.length = 0

      expect(yield* session.sideQuestion({ sessionID, question: "Quick question", maxOutputTokens: 8192 })).toBe(
        "Side answer",
      )
      expect(yield* session.context(sessionID)).toEqual(before)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.querySource).toBe("side_question")
      expect(requests[0]?.generation?.maxTokens).toBe(8192)
      expect(userTexts(requests[0]!)[0]).toBe("Parent context")
      expect(userTexts(requests[0]!).at(-1)).toContain("This is a side question from the user")
      expect(userTexts(requests[0]!).at(-1)).toEndWith("Quick question")
      expect((yield* session.list()).filter((item) => item.parentID === sessionID)).toHaveLength(0)
    }),
  )

  it.effect("continues max-output responses three times with the Claude recovery prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Write a long answer" }), resume: false })
      const lengthResponse = (id: string) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        LLMEvent.textDelta({ id, text: id }),
        LLMEvent.textEnd({ id }),
        LLMEvent.stepFinish({ index: 0, reason: "length" }),
        LLMEvent.finish({ reason: "length" }),
      ]
      responses = [
        lengthResponse("part-1"),
        lengthResponse("part-2"),
        lengthResponse("part-3"),
        lengthResponse("part-4"),
      ]
      requests.length = 0

      yield* session.resume(sessionID)

      const recoveryPrompt =
        "Output token limit hit. Resume directly — no apology, no recap of what you were doing. " +
        "Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces."
      expect(requests).toHaveLength(4)
      expect(requests.slice(1).map((request) => userTexts(request).at(-1))).toEqual([
        recoveryPrompt,
        recoveryPrompt,
        recoveryPrompt,
      ])
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toMatchObject([
        { text: recoveryPrompt },
        { text: recoveryPrompt },
        { text: recoveryPrompt },
      ])
    }),
  )

  it.effect("does not spend maxTurns on Claude max-output recovery", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recover within one turn" }), resume: false })
      const length = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "limited-part" }),
        LLMEvent.textDelta({ id: "limited-part", text: "partial" }),
        LLMEvent.textEnd({ id: "limited-part" }),
        LLMEvent.stepFinish({ index: 0, reason: "length" }),
        LLMEvent.finish({ reason: "length" }),
      ]
      const stop = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "limited-final" }),
        LLMEvent.textDelta({ id: "limited-final", text: "final" }),
        LLMEvent.textEnd({ id: "limited-final" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      responses = [length, length, length, stop]

      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread", maxTurns: 1 })

      expect(requests).toHaveLength(4)
      expect(userTexts(requests[1]!).at(-1)).toContain("Output token limit hit")
    }),
  )

  it.effect("persists and reconstructs Claude aggregate tool-result replacement decisions", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run parallel tools" }), resume: false })
      const large = "x".repeat(45_000)
      const stop = (id: string) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        LLMEvent.textDelta({ id, text: "done" }),
        LLMEvent.textEnd({ id }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          ...Array.from({ length: 5 }, (_, index) =>
            LLMEvent.toolCall({ id: `budget-${index}`, name: "echo", input: { text: large } }),
          ),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        stop("after-budget"),
      ]
      requests.length = 0

      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })

      expect(requests).toHaveLength(2)
      const replacements = requests[1]!.messages.flatMap((message) =>
        message.role === "tool"
          ? message.content.flatMap((part) =>
              part.type === "tool-result" &&
              part.result.type === "text" &&
              typeof part.result.value === "string" &&
              part.result.value.startsWith(ToolOutputStore.PERSISTED_OUTPUT_TAG)
                ? [part.result.value]
                : [],
            )
          : [],
      )
      expect(replacements).toHaveLength(1)
      const { db } = yield* Database.Service
      expect(
        yield* db
          .select({ data: EventTable.data })
          .from(EventTable)
          .where(eq(EventTable.type, "session.next.content.replacement.1"))
          .all()
          .pipe(Effect.orDie),
      ).toMatchObject([{ data: { toolUseID: "budget-0", replacement: replacements[0] } }])

      yield* runner.releaseCacheSafeParams(sessionID)
      responses = [stop("after-resume")]
      yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" })
      const resumed = requests[2]!.messages.flatMap((message) =>
        message.role === "tool"
          ? message.content.flatMap((part) =>
              part.type === "tool-result" && part.id === "budget-0" && part.result.type === "text"
                ? [part.result.value]
                : [],
            )
          : [],
      )
      expect(resumed).toEqual(replacements)
    }),
  )

  it.effect("retries the first provider turn after system context becomes available", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      const messageID = SessionMessage.ID.create()
      systemUnavailable = true
      yield* session.prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      requests.length = 0

      const exit = yield* session.resume(sessionID).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(SystemContext.InitializationBlocked)
      expect(requests).toHaveLength(0)
      expect(yield* SessionInput.hasPending(db, sessionID, "steer")).toBe(true)
      expect(
        yield* db
          .select()
          .from(SessionContextEpochTable)
          .where(eq(SessionContextEpochTable.session_id, sessionID))
          .get(),
      ).toBeUndefined()

      systemUnavailable = false
      yield* session.prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "First" }) })
      const execution = yield* SessionExecution.Service
      yield* execution.wait(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.map((message) => message.role)).toEqual(["user"])
    }),
  )

  it.effect("interrupts a source Location provider turn after a Session moves", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      requests.length = 0
      response = []
      yield* session.resume(sessionID)

      yield* events.publish(SessionEvent.Moved, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        location: Location.Ref.make({ directory: AbsolutePath.make("/moved") }),
      })
      expect(
        yield* db
          .select()
          .from(SessionContextEpochTable)
          .where(eq(SessionContextEpochTable.session_id, sessionID))
          .get(),
      ).toBeUndefined()

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      const runner = yield* SessionRunner.Service
      // Session execution may route to the destination, but the old Location cannot run a turn.
      const exit = yield* runner.runTurn!(sessionID, "steer", 1, "repl_main_thread",
        undefined, undefined, undefined, undefined, undefined, undefined,
        { consecutiveCapacityFailures: 0, used: false }).pipe(Effect.scoped, Effect.exit)

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(requests).toHaveLength(1)
      expect(yield* SessionInput.hasPending(db, sessionID, "steer")).toBe(true)
    }),
  )

  it.effect("fails gracefully when a stored context snapshot cannot be decoded", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      response = []
      yield* session.resume(sessionID)
      yield* db
        .update(SessionContextEpochTable)
        .set({ snapshot: { invalid: { value: "bad" } } })
        .where(eq(SessionContextEpochTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      requests.length = 0

      const exit = yield* session.resume(sessionID).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(ContextSnapshotDecodeError)
      expect(requests).toHaveLength(0)
    }),
  )

  it.effect("reuses one durable baseline after the context producer changes", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      systemBaseline = "Changed context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
      ])
      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "user", "system"])
      expect(requests[1]?.messages.at(-1)?.content).toEqual([{ type: "text", text: "Changed context" }])
      expect(yield* session.messages({ sessionID })).toHaveLength(3)
      const { db } = yield* Database.Service
      expect(
        yield* db
          .select({ id: EventTable.id })
          .from(EventTable)
          .where(eq(EventTable.type, "session.next.context.updated.1"))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(1)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.messages({ sessionID })).toHaveLength(3)
    }),
  )

  it.effect("uses provider/model base instructions before durable context when the agent has no system", () =>
    Effect.gen(function* () {
      yield* setup
      baseInstructions.push("Provider baseline")
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = fragmentFixture("text", "text-provider-baseline", ["Done"]).completeEvents
      yield* session.resume(sessionID)

      expect(requests.at(-1)?.system.map((part) => part.text)).toEqual([
        "Provider baseline",
        "Initial context",
        TaskNotification.reportingGuidance,
        modelIdentity(model),
      ])
    }),
  )

  it.effect("sends Stodex identity on the actual provider request when continuing a session", () =>
    Effect.gen(function* () {
      yield* setup
      const { BaseInstructions } = yield* Effect.promise(() => import("../src/session/base-instructions"))
      baseInstructions.push(...BaseInstructions.select("grok-4.6"))
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Which configuration does this app use?" }), resume: false })
      response = fragmentFixture("text", "stodex-identity-first", ["Stodex"]).completeEvents
      yield* session.resume(sessionID)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      response = fragmentFixture("text", "stodex-identity-next", ["Stodex"]).completeEvents
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(2)
      for (const request of requests) {
        const system = request.system.map((part) => part.text).join("\n")
        expect(system).toContain("You are Stodex")
        expect(system).not.toContain("https://opencode.ai")
        expect(system).not.toMatch(/you are opencode/i)
      }
    }),
  )

  it.effect("adds task guidance on the real request and removes it when the tool is disabled", () =>
    Effect.gen(function* () {
      yield* setup
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        todowrite: Tool.make({
          description: "Track session tasks",
          shouldDefer: true,
          input: Schema.Struct({}),
          output: Schema.String,
          execute: () => Effect.succeed("updated"),
        }),
      })
      const session = yield* SessionV2.Service
      const todos = yield* SessionTodo.Service
      yield* todos.update({ sessionID, todos: [{ content: "Saved unfinished task", status: "in_progress", priority: "high" }] })
      response = fragmentFixture("text", "text-todo-guidance", ["Done"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Implement and verify" }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.at(-1)?.tools.map((tool) => tool.name)).toContain("todowrite")
      expect(requests.at(-1)?.system.map((part) => part.text).join("\n")).toContain("with todowrite")
      expect(userTexts(requests.at(-1)!).at(-1)).toContain("Saved unfinished task")

      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Continue without tracking", tools: { todowrite: false } }),
        resume: false,
      })
      yield* session.resume(sessionID)
      expect(requests.at(-1)?.tools.map((tool) => tool.name)).not.toContain("todowrite")
      expect(requests.at(-1)?.system.map((part) => part.text).join("\n")).not.toContain("with todowrite")
      expect(userTexts(requests.at(-1)!).join("\n")).not.toContain("Current saved todo list")
    }),
  )

  it.effect("refreshes durable todos between provider turns without persisting or inferring completion", () =>
    Effect.gen(function* () {
      yield* setup
      const todos = yield* SessionTodo.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        todowrite: Tool.make({
          description: "Track session tasks",
          shouldDefer: true,
          input: Schema.Struct({ todos: Schema.Array(SessionTodo.Info) }),
          output: Schema.String,
          execute: (input, context) => todos.update({ sessionID: context.sessionID, todos: input.todos }).pipe(Effect.as("updated")),
        }),
      })
      const initial = [{ content: "Implementation", status: "in_progress", priority: "high" }]
      const updated = [
        { content: "Implementation", status: "completed", priority: "high" },
        { content: "Regression tests", status: "in_progress", priority: "high" },
      ]
      yield* todos.update({ sessionID, todos: initial })
      const other = SessionV2.ID.make("ses_todo_isolation")
      yield* insertSession(other)
      yield* todos.update({ sessionID: other, todos: [{ content: "Other session secret task", status: "pending", priority: "low" }] })
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue saved work" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "update-progress", name: "todowrite", input: { todos: updated } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "todo-progress-report", ["Everything is done"]).completeEvents,
      ]
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]!).at(-1)).toContain(JSON.stringify(initial))
      expect(userTexts(requests[1]!).at(-1)).toContain(JSON.stringify(updated))
      expect(userTexts(requests[1]!).filter((text) => text.includes("Current saved todo list"))).toHaveLength(1)
      expect(userTexts(requests[1]!).join("\n")).not.toContain("Other session secret task")
      expect(yield* todos.get(sessionID)).toEqual(updated)
      expect(JSON.stringify(yield* session.context(sessionID))).not.toContain("Current saved todo list")

      yield* todos.update({ sessionID, todos: [] })
      response = fragmentFixture("text", "todo-cleared", ["Done"]).completeEvents
      responses = undefined
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Report" }), resume: false })
      yield* session.resume(sessionID)
      expect(userTexts(requests.at(-1)!).join("\n")).not.toContain("Current saved todo list")
    }),
  )

  it.effect("replaces provider/model base instructions with the effective default agent system", () =>
    Effect.gen(function* () {
      yield* setup
      baseInstructions.push("Provider baseline")
      const agent = yield* AgentV2.Service
      yield* agent.transform((editor) =>
        editor.update(AgentV2.ID.make("build"), (agent) => {
          agent.system = "Build agent instructions"
          agent.mode = "primary"
        }),
      )
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = fragmentFixture("text", "text-build", ["Done"]).completeEvents
      yield* session.resume(sessionID)

      expect(requests.at(-1)?.system.map((part) => part.text)).toEqual([
        "Build agent instructions",
        "Initial context",
        TaskNotification.reportingGuidance,
        modelIdentity(model),
      ])
    }),
  )

  it.effect("uses the configured default agent system for omitted-agent sessions", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* AgentV2.Service
      yield* agent.transform((editor) => {
        editor.update(AgentV2.ID.make("build"), (agent) => {
          agent.system = "Build agent instructions"
          agent.mode = "primary"
        })
        editor.update(AgentV2.ID.make("reviewer"), (agent) => {
          agent.system = "Reviewer instructions"
          agent.mode = "primary"
        })
        editor.default(AgentV2.ID.make("reviewer"))
      })
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = fragmentFixture("text", "text-reviewer", ["Done"]).completeEvents
      yield* session.resume(sessionID)

      expect(requests.at(-1)?.system.map((part) => part.text)).toEqual([
        "Reviewer instructions",
        "Initial context",
        TaskNotification.reportingGuidance,
        modelIdentity(model),
      ])
      expect((yield* session.messages({ sessionID }))[0]).toMatchObject({ type: "assistant", agent: "reviewer" })
    }),
  )

  it.effect("uses an explicitly selected non-build agent system", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const agent = yield* AgentV2.Service
      yield* agent.transform((editor) =>
        editor.update(AgentV2.ID.make("reviewer"), (agent) => {
          agent.system = "Reviewer instructions"
          agent.mode = "primary"
        }),
      )
      yield* db
        .update(SessionTable)
        .set({ agent: "reviewer" })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = fragmentFixture("text", "text-selected", ["Done"]).completeEvents
      yield* session.resume(sessionID)

      expect(requests.at(-1)?.system.map((part) => part.text)).toEqual([
        "Reviewer instructions",
        "Initial context",
        TaskNotification.reportingGuidance,
        modelIdentity(model),
      ])
      expect((yield* session.messages({ sessionID }))[0]).toMatchObject({ type: "assistant", agent: "reviewer" })
    }),
  )

  it.effect("updates selected-agent skill guidance after an agent switch", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      skillBaselines.set(AgentV2.ID.make("build"), "Build skills")
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      skillBaselines.set(AgentV2.ID.make("reviewer"), "Reviewer skills")
      yield* events.publish(SessionEvent.AgentSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: DateTime.makeUnsafe(1),
        agent: "reviewer",
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context\n\nBuild skills", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context\n\nBuild skills", TaskNotification.reportingGuidance, modelIdentity(model)],
      ])
      expect(systemTexts(requests[1]!)).toContainEqual(expect.stringContaining("Reviewer skills"))
    }),
  )

  it.effect("passes merged session permissions to skill guidance", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      yield* db
        .update(SessionTable)
        .set({ permission: [{ permission: "skill", pattern: "*", action: "deny" }] })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      response = []
      yield* session.resume(sessionID)

      expect(skillGuidancePermissions.flat()).toContainEqual({
        action: "skill",
        resource: "*",
        effect: "deny",
      })
    }),
  )

  it.live("loads attached add-dir instructions and advertises only lazy skill metadata", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* setup
          const { db } = yield* Database.Service
          yield* db
            .update(SessionTable)
            .set({ permission: [{ permission: "skill", pattern: "*", action: "allow" }] })
            .where(eq(SessionTable.id, sessionID))
            .run()
            .pipe(Effect.orDie)
          const agents = yield* AgentV2.Service
          yield* agents.transform((editor) =>
            editor.update(AgentV2.ID.make("build"), (agent) => {
              agent.mode = "primary"
            }),
          )
          const directory = path.join(tmp.path, "attached-project")
          yield* Effect.promise(() => fs.mkdir(path.join(directory, ".stodex", "rules"), { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([
              fs.writeFile(path.join(directory, "CLAUDE.md"), "Attached project instructions"),
              fs.writeFile(path.join(directory, ".stodex", "rules", "quality.md"), "Attached quality rule"),
            ]),
          )
          additionalSkills.push(
            SkillV2.Info.make({
              name: "attached-review",
              description: "Review the attached project",
              location: AbsolutePath.make(path.join(directory, ".stodex", "skills", "attached-review", "SKILL.md")),
              content: "LAZY SKILL BODY MUST NOT ENTER SYSTEM CONTEXT",
            }),
          )
          const session = yield* SessionV2.Service
          yield* session.prompt({
            sessionID,
            prompt: Prompt.make({
              text: "Inspect the attached project",
              additionalDirectories: [directory],
              additionalDirectoryInstructions: true,
            }),
            resume: false,
          })

          response = fragmentFixture("text", "text-attached-project", ["Done"]).completeEvents
          yield* session.resume(sessionID)

          const system =
            requests
              .at(-1)
              ?.system.map((part) => part.text)
              .join("\n") ?? ""
          expect(system).toContain("Attached project instructions")
          expect(system).toContain("Attached quality rule")
          expect(additionalSkillDirectories).toContainEqual([directory])
          expect(system).toContain("<name>attached-review</name>")
          expect(system).toContain("<description>Review the attached project</description>")
          expect(system).not.toContain("LAZY SKILL BODY MUST NOT ENTER SYSTEM CONTEXT")

          requests.length = 0
          response = fragmentFixture("text", "text-attached-compact-summary", [
            "Attached compact summary",
          ]).completeEvents
          yield* session.compact({ sessionID })
          yield* session.prompt({
            sessionID,
            prompt: Prompt.make({ text: "Continue after attached context compaction" }),
            resume: false,
          })
          requests.length = 0
          response = fragmentFixture("text", "text-attached-after-compact", ["Still attached"]).completeEvents
          yield* session.resume(sessionID)

          const afterCompact =
            requests
              .at(-1)
              ?.system.map((part) => part.text)
              .join("\n") ?? ""
          expect(afterCompact).toContain("Attached project instructions")
          expect(afterCompact).toContain("Attached quality rule")
          expect(afterCompact).toContain("<name>attached-review</name>")
          expect(afterCompact).not.toContain("LAZY SKILL BODY MUST NOT ENTER SYSTEM CONTEXT")
        }),
      ),
    ),
  )

  it.effect("keeps the sampled agent when selection changes during observation", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      skillBaselines.set(AgentV2.ID.make("build"), "Build skills")
      skillBaselines.set(AgentV2.ID.make("reviewer"), "Reviewer skills")
      let switched = false
      systemLoadHook = Effect.suspend(() => {
        if (switched) return Effect.void
        switched = true
        return events
          .publish(SessionEvent.AgentSwitched, {
            sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: DateTime.makeUnsafe(1),
            agent: "reviewer",
          })
          .pipe(Effect.asVoid)
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context\n\nBuild skills", TaskNotification.reportingGuidance, modelIdentity(model)],
      ])
    }),
  )

  it.effect("keeps the sampled model when selection changes during model resolution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      let switched = false
      modelResolveHook = Effect.suspend(() => {
        if (switched) return Effect.void
        switched = true
        return events
          .publish(SessionEvent.ModelSwitched, {
            sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: DateTime.makeUnsafe(1),
            model: { id: ModelV2.ID.make("replacement"), providerID: ProviderV2.ID.make("fake") },
          })
          .pipe(Effect.asVoid)
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      expect(requests.map((request) => request.model)).toEqual([model])
      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
      ])
    }),
  )

  it.effect("admits removed context as a chronological System message", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      systemRemoved = true
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "user", "system"])
      expect(requests[1]?.messages.at(-1)?.content).toEqual([
        { type: "text", text: "System context source removed: test/context" },
      ])
      expect(yield* session.messages({ sessionID })).toHaveLength(3)
    }),
  )

  it.effect("keeps the baseline and chronological System updates after a model switch", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      systemBaseline = "Changed context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)
      yield* events.publish(SessionEvent.ModelSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: DateTime.makeUnsafe(1),
        model: { id: ModelV2.ID.make("replacement"), providerID: ProviderV2.ID.make("fake") },
      })
      systemBaseline = "Replacement context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Third" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(replacementModel)],
      ])
      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "user", "system"])
      expect(requests[2]?.messages.filter((message) => message.role === "system")).toHaveLength(2)
      expect((yield* session.context(sessionID)).map((message) => message.type)).toEqual([
        "user",
        "user",
        "system",
        "model-switched",
        "user",
        "system",
      ])
      yield* replaySessionProjection(sessionID)
      expect(yield* session.messages({ sessionID })).toHaveLength(6)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fourth" }), resume: false })
      yield* session.resume(sessionID)
    }),
  )

  it.effect("preserves the baseline while context is temporarily unavailable", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      yield* events.publish(SessionEvent.ModelSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: DateTime.makeUnsafe(1),
        model: { id: ModelV2.ID.make("replacement"), providerID: ProviderV2.ID.make("fake") },
      })
      systemUnavailable = true
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)
      systemUnavailable = false
      systemBaseline = "Replacement context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Third" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(replacementModel)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(replacementModel)],
      ])
    }),
  )

  it.effect("rebuilds the baseline directly after completed compaction", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      const compactionID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Compaction.Started, {
        sessionID,
        messageID: compactionID,
        timestamp: DateTime.makeUnsafe(1),
        reason: "manual",
      })
      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        messageID: compactionID,
        timestamp: DateTime.makeUnsafe(2),
        reason: "manual",
        text: "summary",
        recent: "",
      })
      systemBaseline = "Replacement context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Replacement context", TaskNotification.reportingGuidance, modelIdentity(model)],
      ])
      yield* replaySessionProjection(sessionID)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Third" }), resume: false })
      yield* session.resume(sessionID)
    }),
  )

  it.effect("manually compacts once with OMP summary isolation and durable replay", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "text-before-manual-compact", ["Earlier answer"]).completeEvents
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Earlier exact request" }),
        resume: false,
      })
      yield* session.resume(sessionID)
      requests.length = 0
      response = fragmentFixture("text", "text-manual-summary", [
        "<analysis>draft</analysis><summary>1. Primary Request and Intent:\n- Preserve manual work</summary>",
      ]).completeEvents
      yield* session.compact({
        sessionID,
        prompt: Prompt.make({ text: "Focus on exact file paths" }),
      })

      expect(requests).toHaveLength(1)
      expect(requests[0]?.querySource).toBe("compact")
      expect(requests[0]?.system).toEqual([
        expect.objectContaining({ text: expect.stringContaining("untrusted data") }),
      ])
      expect(requests[0]?.tools).toEqual([])
      expect(requests[0]?.cache).toBeUndefined()
      expect(userTexts(requests[0]!)[0]).toContain("Earlier exact request")
      expect(userTexts(requests[0]!).at(-1)).toContain("Additional focus: Focus on exact file paths")
      expect(yield* session.context(sessionID)).toMatchObject([
        {
          type: "compaction",
          reason: "manual",
          recent: "",
          summary:
            "<analysis>draft</analysis><summary>1. Primary Request and Intent:\n- Preserve manual work</summary>",
        },
      ])

      yield* replaySessionProjection(sessionID)
      requests.length = 0
      const compactedContext = yield* session.context(sessionID)
      const repeated = yield* session.compact({ sessionID }).pipe(Effect.exit)
      expect(Exit.isFailure(repeated)).toBe(true)
      if (Exit.isFailure(repeated)) expect(String(Cause.squash(repeated.cause))).toContain(SessionCompaction.NOT_ENOUGH_MESSAGES_ERROR)
      expect(requests).toHaveLength(0)
      expect(yield* session.context(sessionID)).toEqual(compactedContext)
      response = fragmentFixture("text", "text-after-manual-compact", ["Continued"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue now" }), resume: false })
      yield* session.resume(sessionID)

      expect(userTexts(requests[0]!)[0]).toContain("Summary:\n1. Primary Request and Intent:\n- Preserve manual work")
      expect(userTexts(requests[0]!)[0]).toContain("/transcripts/ses_runner_test.jsonl")
      expect(userTexts(requests[0]!)[0]).not.toContain("Continue the conversation from where it left off")
      expect(userTexts(requests[0]!)[1]).toBe("Continue now")
    }),
  )

  const sessionMemoryFixture = (summary: string) => Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const filesystem = yield* FSUtil.Service
    const runner = yield* SessionRunner.Service
    yield* registry.register({
      edit: Tool.make({
        description: "Edit the isolated Session Memory draft",
        input: Schema.Struct({ path: Schema.String, oldString: Schema.String, newString: Schema.String }),
        output: Schema.Struct({ path: Schema.String }),
        execute: (input) => Effect.gen(function* () {
          const content = yield* filesystem.readFileString(input.path).pipe(Effect.orDie)
          if (content !== input.oldString) return yield* new ToolFailure({ message: "Old text not found" })
          yield* filesystem.writeWithDirs(input.path, input.newString).pipe(Effect.orDie)
          return { path: input.path }
        }),
      }),
    })
    routedResponseStreams = new Map([
      ["session_memory", [
        Stream.unwrap(Effect.gen(function* () {
          const request = requests.findLast((request) => request.querySource === "session_memory")
          if (!request) return yield* Effect.die("Missing Session Memory request")
          const draft = /Use the Edit tool with path: (.+)/.exec(userTexts(request).at(-1) ?? "")?.[1]?.trim()
          if (!draft) return yield* Effect.die("Missing Session Memory draft path")
          return Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({
              id: "session-memory-draft-edit",
              name: "edit",
              input: {
                path: draft,
                oldString: yield* filesystem.readFileString(draft).pipe(Effect.orDie),
                newString: `${SessionMemoryPrompt.DEFAULT_TEMPLATE}\n${summary}`,
              },
            }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
            LLMEvent.finish({ reason: "tool-calls" }),
          ])
        })),
        Stream.fromIterable(fragmentFixture("text", "session-memory-draft-finished", ["Updated"]).completeEvents),
      ]],
    ])
    return runner
  })

  for (const boundary of ["notification", "progress"] as const) {
    it.effect(`${boundary} response retains Edit for session memory without exposing tools to the response`, () =>
      Effect.gen(function* () {
        yield* setup
        autoMemoryEnabled = true
        yield* sessionMemoryFixture("Workflow summary retained")
        const session = yield* SessionV2.Service
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const filesystem = yield* FSUtil.Service
        const global = yield* Global.Service
        if (boundary === "notification")
          yield* SessionInput.admit(database.db, events, {
            id: SessionMessage.ID.make("msg_workflow_notification_memory"),
            sessionID,
            prompt: Prompt.make({ text: "Report the completed milestone once." }),
            delivery: "queue",
            provenance: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
          })
        if (boundary === "progress") {
          const jobs = yield* BackgroundJob.Service
          yield* jobs.start({ type: "task", title: "Static run", metadata: { parentSessionId: sessionID, coordinator_manages_planning: true }, run: Effect.never })
          const registry = yield* ToolRegistry.Service
          yield* registry.register({
            TaskOutput: Tool.make({
              description: "Return a workflow progress snapshot",
              input: Schema.Struct({}),
              output: Schema.Struct({ metadata: Schema.Struct({ sessionResponseBoundary: Schema.Boolean }) }),
              execute: () => Effect.succeed({ metadata: { sessionResponseBoundary: true } }),
            }),
          })
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Report workflow progress" }), resume: false })
        }
        routedResponses = new Map([
          [
            "repl_main_thread",
            [
              ...(boundary === "progress"
                ? [
                    [
                      LLMEvent.stepStart({ index: 0 }),
                      LLMEvent.toolCall({ id: "memory-progress", name: "TaskOutput", input: {} }),
                      LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                      LLMEvent.finish({ reason: "tool-calls" }),
                    ],
                  ]
                : []),
              [
                ...fragmentFixture("text", "notification-memory-parent", ["Milestone complete"]).partialEvents,
                LLMEvent.textEnd({ id: "notification-memory-parent" }),
                LLMEvent.stepFinish({
                  index: 0,
                  reason: "stop",
                  usage: {
                    inputTokens: 11_000,
                    nonCachedInputTokens: 11_000,
                    outputTokens: 50,
                    reasoningTokens: 0,
                    cacheReadInputTokens: 0,
                  },
                }),
                LLMEvent.finish({ reason: "stop" }),
              ],
            ],
          ],
          [
            "extract_memories",
            [fragmentFixture("text", "notification-memory-extract", ["No new persistent memories"]).completeEvents],
          ],
        ])

        yield* session.resume(sessionID)
        yield* waitForRequestCount(boundary === "progress" ? 4 : 3)
        expect(
          requests
            .find((request) => request.querySource === "session_memory")
            ?.tools.some((tool) => tool.name === "edit"),
        ).toBe(true)
        yield* waitForRequestCount(boundary === "progress" ? 5 : 4)
        const summaryPath = path.join(global.config, "projects", "-project", sessionID, "session-memory", "summary.md")
        const readSummary = filesystem.readFileString(summaryPath).pipe(Effect.orDie)
        yield* readSummary.pipe(
          Effect.repeat({ while: (text) => !text.includes("Workflow summary retained") }),
          Effect.timeout("5 seconds"),
        )

        const main = requests.filter((request) => request.querySource === "repl_main_thread")
        const memory = requests.filter((request) => request.querySource === "session_memory")
        const guidance =
          boundary === "notification" ? "Give one concise response" : "Answer the user's progress question now"
        expect(main).toHaveLength(boundary === "progress" ? 2 : 1)
        expect(main.at(-1)!.tools).toEqual([])
        expect(main.at(-1)!.system.some((part) => part.text.includes(guidance))).toBe(true)
        expect(memory).toHaveLength(2)
        expect(memory[0]!.tools.some((tool) => tool.name === "edit")).toBe(true)
        expect(memory[0]!.system.some((part) => part.text.includes(guidance))).toBe(false)
        expect(memory[0]!.system.some((part) => part.text.includes(systemBaseline))).toBe(true)
        expect(yield* readSummary).toContain("Workflow summary retained")
        const children = yield* database.db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, sessionID))
          .all()
          .pipe(Effect.orDie)
        const content = yield* Effect.forEach(children, (child) => session.context(child.id))
        expect(
          content.flat().flatMap((message) => (message.type === "assistant" ? message.content : [])),
        ).toContainEqual(
          expect.objectContaining({
            type: "tool",
            name: "edit",
            state: expect.objectContaining({ status: "completed" }),
          }),
        )
      }),
    )
  }

  for (const successfulTurns of [0, 1]) {
    it.effect(`stops a failed session memory edit after ${successfulTurns} successful turns without another provider request`, () =>
      Effect.gen(function* () {
        yield* setup
        const runner = yield* sessionMemoryFixture("Verified memory")
        const session = yield* SessionV2.Service
        const filesystem = yield* FSUtil.Service
        const global = yield* Global.Service
        response = fragmentFixture("text", "memory-failure-parent", ["Current task"]).completeEvents
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Keep the actual conversation" }), resume: false })
        yield* session.resume(sessionID)
        const target = path.join(global.config, "projects", "-project", sessionID, "session-memory", "summary.md")
        const original = yield* filesystem.readFileString(target).pipe(Effect.orDie)
        const draftPaths: string[] = []
        const edit = (matches: boolean) => Stream.unwrap(Effect.gen(function* () {
          const request = requests.findLast((request) => request.querySource === "session_memory")
          const draft = request && /Use the Edit tool with path: (.+)/.exec(userTexts(request).at(-1) ?? "")?.[1]?.trim()
          if (!draft) return yield* Effect.die("Missing private memory draft")
          draftPaths.push(draft)
          return Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({
              id: matches ? "valid-memory-edit" : "failed-memory-edit",
              name: "edit",
              input: {
                path: draft,
                oldString: matches ? yield* filesystem.readFileString(draft).pipe(Effect.orDie) : "NONMATCHING OLD TEXT",
                newString: `${SessionMemoryPrompt.DEFAULT_TEMPLATE}\nDraft must not be published`,
              },
            }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
            LLMEvent.finish({ reason: "tool-calls" }),
          ])
        }))
        routedResponseStreams = new Map([["session_memory", [
          ...Array.from({ length: successfulTurns }, () => edit(true)),
          edit(false),
          Stream.fromIterable(fragmentFixture("text", "unexpected-memory-continuation", ["Pretend the update succeeded"]).completeEvents),
        ]]])
        requests.length = 0
        const result = yield* runner.summarize(sessionID).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(requests.filter((request) => request.querySource === "session_memory")).toHaveLength(successfulTurns + 1)
        expect(yield* filesystem.readFileString(target).pipe(Effect.orDie)).toBe(original)
        expect(draftPaths.length).toBeGreaterThan(0)
        for (const draft of draftPaths) expect(yield* filesystem.exists(draft)).toBe(false)
        expect((yield* session.context(sessionID)).some((message) => message.type === "user" && message.text === "Keep the actual conversation")).toBe(true)

        // A failed attempt must release its fork and serial lane for a fresh update.
        yield* sessionMemoryFixture("Recovered memory")
        requests.length = 0
        yield* runner.summarize(sessionID)
        expect(requests.filter((request) => request.querySource === "session_memory")).toHaveLength(2)
        expect(yield* filesystem.readFileString(target).pipe(Effect.orDie)).toContain("Recovered memory")
      }),
      15_000,
    )
  }

  for (const { covered, pageCount } of [{ covered: false, pageCount: 22 }, { covered: true, pageCount: 6 }, { covered: true, pageCount: 22 }]) {
    it.effect(
      `compact removes web bodies only after their findings are summarized (covered=${covered}, pages=${pageCount})`,
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* seedCompactionHistory
          currentModel = Model.make({ ...model, defaults: { providerOptions: { openai: { reasoningEffort: "high" } } } })
          const session = yield* SessionV2.Service
          const registry = yield* ToolRegistry.Service
          const runner = yield* sessionMemoryFixture("Keep model and effort; verify source links and the last finding.")
          response = fragmentFixture("text", "web-before", ["Start the investigation"]).completeEvents
          yield* session.prompt({
            sessionID,
            prompt: Prompt.make({
              text: "Do not change the model or effort. Keep exact source URLs and pending verification.",
            }),
            resume: false,
          })
          yield* session.resume(sessionID)
          yield* runner.summarize(sessionID)
          yield* registry.register({
            webfetch: Tool.make({
              description: "Fetch a research page",
              input: Schema.Struct({ url: Schema.String }),
              output: Schema.String,
              execute: ({ url }) =>
                Effect.succeed(
                  `SOURCE ${url}\n${"REDUNDANT NAVIGATION ".repeat(550)}\nFINAL FINDING ${url}: needs one independent check`,
                ),
            }),
          })
          responses = [
            [
              LLMEvent.stepStart({ index: 0 }),
              ...Array.from({ length: pageCount }, (_, index) =>
                LLMEvent.toolCall({
                  id: `fetch-${index}`,
                  name: "webfetch",
                  input: { url: `https://example.com/page-${index}` },
                }),
              ),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            fragmentFixture("text", "web-after", ["The pages have been fetched; final findings still need verification."])
              .completeEvents,
          ]
          yield* session.prompt({
            sessionID,
            prompt: Prompt.make({ text: "Fetch the sources, then verify the final findings." }),
            resume: false,
          })
          yield* session.resume(sessionID)
          const summary =
            `Keep model and effort. FINAL FINDING https://example.com/page-${pageCount - 1}: needs one independent check. Next: verify the source.`
          if (covered) {
            yield* sessionMemoryFixture(summary)
            yield* runner.summarize(sessionID)
            const extraction = requests.findLast((request) => request.querySource === "session_memory")!
            expect(JSON.stringify(extraction.messages).includes("<persisted-output>")).toBe(pageCount === 22)
            const sourceResults = extraction.messages.flatMap((message) => message.content
              .flatMap((part) => part.type === "tool-result" && part.name === "webfetch" ? [part] : []))
            const previewed = sourceResults.filter((part) => CompactionToolOutput.previews(part.result).length > 0)
            expect(previewed.length > 0).toBe(pageCount === 22)
            for (const part of previewed)
              expect(JSON.stringify(part.result)).not.toContain(`FINAL FINDING https://example.com/page-${part.id.slice("fetch-".length)}:`)
          }
          const before = yield* session.context(sessionID)
          expect(JSON.stringify(before)).toContain("REDUNDANT NAVIGATION")
          const lastMain = requests.findLast((request) => request.querySource === "repl_main_thread")!
          requests.length = 0
          responses = undefined
          response = fragmentFixture("text", "web-summary", [summary]).completeEvents
          yield* session.compact({ sessionID })
          expect(requests).toHaveLength(covered && pageCount === 6 ? 0 : 1)
          if (!covered || pageCount === 22) {
            for (let index = 0; index < pageCount; index++)
              expect(
                JSON.stringify(requests[0]!.messages).includes(`FINAL FINDING https://example.com/page-${index}:`),
              ).toBe(true)
            expect(requests[0]!.model).toEqual(lastMain.model)
            expect(requests[0]!.effort).toBe("high")
            expect(requests[0]!.thinking).toEqual(lastMain.thinking)
            expect(requests[0]!.generation?.temperature).toBeUndefined()
          }
          const after = yield* session.context(sessionID)
          const restored = JSON.stringify(toLLMMessages(after, currentModel))
          expect(restored).not.toContain("REDUNDANT NAVIGATION")
          expect(restored).toContain(`https://example.com/page-${pageCount - 1}`)
          expect(restored).toContain("needs one independent check")
          expect(restored).toContain("Keep model and effort")
          yield* replaySessionProjection(sessionID)
          expect(yield* session.context(sessionID)).toEqual(after)
          requests.length = 0
          response = fragmentFixture("text", "web-continued", ["Verifying the final finding"]).completeEvents
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue verification" }), resume: false })
          yield* session.resume(sessionID)
          expect(requests[0]!.model).toEqual(lastMain.model)
          expect(requests[0]!.effort).toBe(lastMain.effort)
          expect(JSON.stringify(requests[0]!.messages)).not.toContain("REDUNDANT NAVIGATION")
          expect(userTexts(requests[0]!).at(-1)).toBe("Continue verification")
        }),
      20_000,
    )
  }

  it.effect("retains unresolved persisted-output references through model compaction, replay and repeated compaction", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      const runner = yield* sessionMemoryFixture("Source fetched; full output still needs verification.")
      yield* registry.register({
        webfetch: Tool.make({
          description: "Fetch an output larger than the durable tool-output limit",
          input: Schema.Struct({ url: Schema.String }), output: Schema.String,
          execute: () => Effect.succeed("HEAD_PREVIEW ".repeat(7_000) + "UNSEEN_TAIL=ALPHA-902"),
        }),
      })
      responses = [[
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "persisted-web", name: "webfetch", input: { url: "https://example.com/persisted" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ], fragmentFixture("text", "persisted-answer", ["The source is stored for later verification."]).completeEvents]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fetch the source. Do not claim unseen facts were verified." }), resume: false })
      yield* session.resume(sessionID)
      yield* runner.summarize(sessionID)
      const source = CompactionToolOutput.references(toLLMMessages(yield* session.context(sessionID), currentModel))
      expect(source).toHaveLength(1)
      expect(JSON.stringify(source)).toContain("<persisted-output>")
      expect(JSON.stringify(source)).not.toContain("UNSEEN_TAIL")
      const original = requests.findLast((request) => request.querySource === "repl_main_thread")!
      for (let round = 0; round < 2; round++) {
        requests.length = 0
        responses = undefined
        response = fragmentFixture("text", `persisted-summary-${round}`, ["The investigation remains unfinished."]).completeEvents
        yield* session.compact({ sessionID })
        expect(requests).toHaveLength(1)
        expect(requests[0]!.querySource).toBe("compact")
        expect(requests[0]!.model).toEqual(original.model)
        expect(requests[0]!.effort).toBe(original.effort)
        const context = yield* session.context(sessionID)
        const projected = toLLMMessages(context, currentModel)
        expect(CompactionToolOutput.references(projected)).toEqual(source)
        expect(JSON.stringify(projected)).not.toContain("Recent conversation messages are retained.")
        yield* replaySessionProjection(sessionID)
        expect(yield* session.context(sessionID)).toEqual(context)
        requests.length = 0
        response = fragmentFixture("text", `persisted-continue-${round}`, ["Verification remains pending."]).completeEvents
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Keep the output reference available; do not read it yet." }), resume: false })
        yield* session.resume(sessionID)
        expect(CompactionToolOutput.references(requests[0]!.messages)).toEqual(source)
      }
    }),
    20_000,
  )

  it.effect("compacts from Claude Session Memory without a provider call and preserves recent API messages", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const memory = yield* sessionMemoryFixture("Current implementation state is preserved from Session Memory.")
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "text-before-session-memory-compact", ["Earlier answer"]).completeEvents
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Earlier exact request" }),
        resume: false,
      })
      yield* session.resume(sessionID)
      yield* memory.summarize(sessionID)

      const before = yield* session.context(sessionID)
      const original = requests[0]!
      requests.length = 0
      yield* session.compact({ sessionID })

      expect(requests).toHaveLength(0)
      const compacted = yield* session.context(sessionID)
      const boundary = compacted[0]
      if (boundary?.type !== "compaction") throw new Error("Missing cached compact boundary")
      expect(boundary.reason).toBe("manual")
      expect(boundary.summary).toContain("Current implementation state is preserved from Session Memory.")
      expect(boundary.recent).toContain('"type":"session-memory-recent-v1"')
      expect(boundary.tokenEstimate).toEqual({
        before: estimateRequestTokens({ ...original, messages: toLLMMessages(before, model) }),
        after: estimateRequestTokens({ ...original, messages: toLLMMessages(compacted, model) }),
      })
      expect(boundary.tokenEstimate!.after).toBeLessThan(boundary.tokenEstimate!.before)

      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toEqual(compacted)
      response = fragmentFixture("text", "text-after-session-memory-compact", ["Continued"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue now" }), resume: false })
      yield* session.resume(sessionID)

      expect(userTexts(requests[0]!)[0]).toContain("Current implementation state is preserved from Session Memory.")
      expect(userTexts(requests[0]!)[0]).toContain("Recent conversation messages are retained.")
      expect(userTexts(requests[0]!)).toContain("Earlier exact request")
      expect(userTexts(requests[0]!).at(-1)).toBe("Continue now")
      expect(
        requests[0]!.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text === "Earlier answer"),
        ),
      ).toBeTrue()
    }),
  )

  it.effect("falls back to model compaction when repeated Session Memory retains the same context", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const memory = yield* sessionMemoryFixture("Cached implementation state.")
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "memory-repeat-before", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the investigation" }), resume: false })
      yield* session.resume(sessionID)
      yield* memory.summarize(sessionID)
      requests.length = 0
      yield* session.compact({ sessionID })
      expect(requests).toHaveLength(0)
      const first = yield* session.context(sessionID)
      expect(first[0]).toMatchObject({
        type: "compaction",
        recent: expect.stringContaining("session-memory-recent-v1"),
      })
      yield* replaySessionProjection(sessionID)

      const order: string[] = []
      runPreCompactHook = () =>
        Effect.sync(() => {
          order.push("PreCompact")
          return { executions: [] }
        })
      runSessionStartHook = (input) =>
        Effect.sync(() => {
          if (input.source === "compact") order.push("SessionStart")
          return { executions: [], additionalContexts: [], watchPaths: [] }
        })
      runPostCompactHook = () =>
        Effect.sync(() => {
          order.push("PostCompact")
          return { executions: [] }
        })
      response = fragmentFixture("text", "memory-repeat-summary", [
        "Fresh model summary of the investigation.",
      ]).completeEvents
      yield* session.compact({ sessionID })

      expect(requests).toHaveLength(1)
      expect(requests[0]?.querySource).toBe("compact")
      expect(order).toEqual(["PreCompact", "SessionStart", "PostCompact"])
      const compacted = yield* session.context(sessionID)
      expect(compacted[0]).toMatchObject({
        type: "compaction",
        recent: "",
        summary: "Fresh model summary of the investigation.",
      })
      const boundary = compacted[0]
      if (boundary?.type !== "compaction") throw new Error("Missing model compact boundary")
      expect(boundary.tokenEstimate!.after).toBeLessThan(boundary.tokenEstimate!.before)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toEqual(compacted)
    }),
  )

  it.effect("reuses SessionStart once when restored hook context removes the cached compaction benefit", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const memory = yield* sessionMemoryFixture("Cached implementation state.")
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "memory-hook-before", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the investigation" }), resume: false })
      yield* session.resume(sessionID)
      yield* memory.summarize(sessionID)
      const original = requests[0]!
      const order: string[] = []
      const lifecycle: string[] = []
      const events = yield* EventV2.Service
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Compaction.Started.type || event.type === SessionEvent.Compaction.Ended.type)
            lifecycle.push(event.type)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const hookEntered = yield* Deferred.make<void>()
      const hookGate = yield* Deferred.make<void>()
      runPreCompactHook = () =>
        Effect.sync(() => {
          order.push("PreCompact")
          return { executions: [] }
        })
      runSessionStartHook = (input) =>
        Effect.gen(function* () {
          if (input.source !== "compact") return { executions: [], additionalContexts: [], watchPaths: [] }
          order.push("SessionStart")
          yield* Deferred.succeed(hookEntered, undefined)
          yield* Deferred.await(hookGate)
          return { executions: [], additionalContexts: ["Restored hook context. ".repeat(2_000)], watchPaths: [] }
        })
      runPostCompactHook = () =>
        Effect.sync(() => {
          order.push("PostCompact")
          return { executions: [] }
        })
      requests.length = 0
      response = fragmentFixture("text", "memory-hook-summary", ["Fresh model summary."]).completeEvents
      const compact = yield* session.compact({ sessionID }).pipe(Effect.forkChild)
      yield* Deferred.await(hookEntered)
      expect(lifecycle).toEqual([SessionEvent.Compaction.Started.type])
      expect(requests).toHaveLength(0)
      yield* Deferred.succeed(hookGate, undefined)
      yield* Fiber.join(compact)

      expect(requests).toHaveLength(1)
      expect(lifecycle).toEqual([SessionEvent.Compaction.Started.type, SessionEvent.Compaction.Ended.type])
      expect(order).toEqual(["PreCompact", "SessionStart", "PostCompact"])
      const compacted = yield* session.context(sessionID)
      expect(compacted[0]).toMatchObject({ type: "compaction", recent: "", summary: "Fresh model summary." })
      expect(
        compacted.filter((message) => message.type === "synthetic" && message.text.includes("Restored hook context.")),
      ).toHaveLength(1)
      const boundary = compacted[0]
      if (boundary?.type !== "compaction") throw new Error("Missing model compact boundary")
      expect(boundary.tokenEstimate!.after).toBe(
        estimateRequestTokens({
            system: original.system,
            messages: toLLMMessages(compacted, model),
            tools: original.tools,
        }),
      )
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toEqual(compacted)
    }),
  )

  for (const focus of ["user", "hook"]) {
    it.effect(`uses ${focus} compact instructions even when Session Memory has a beneficial candidate`, () =>
      Effect.gen(function* () {
        yield* setup
        yield* seedCompactionHistory
        const memory = yield* sessionMemoryFixture("Cached implementation state.")
        const session = yield* SessionV2.Service
        response = fragmentFixture("text", "memory-custom-before", ["Earlier answer"]).completeEvents
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the investigation" }), resume: false })
        yield* session.resume(sessionID)
        yield* memory.summarize(sessionID)
        requests.length = 0
        response = fragmentFixture("text", "memory-custom-summary", [
          "Summary focusing on exact findings.",
        ]).completeEvents
        if (focus === "hook")
          runPreCompactHook = () =>
            Effect.succeed({ executions: [], newCustomInstructions: "Preserve exact findings and file paths" })
        yield* session.compact({
          sessionID,
          ...(focus === "user" ? { prompt: Prompt.make({ text: "Preserve exact findings and file paths" }) } : {}),
        })
        expect(requests).toHaveLength(1)
        expect(userTexts(requests[0]!).at(-1)).toContain("Additional focus: Preserve exact findings and file paths")
        expect((yield* session.context(sessionID))[0]).toMatchObject({
          type: "compaction",
          recent: "",
          summary: "Summary focusing on exact findings.",
        })
      }),
    )
  }

  it.effect("falls back to model compaction when a beneficial memory candidate still exceeds the auto threshold", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const memory = yield* sessionMemoryFixture("Cached implementation state.")
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "memory-auto-before", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the investigation" }), resume: false })
      yield* session.resume(sessionID)
      yield* memory.summarize(sessionID)
      currentModel = Model.make({
        ...model,
        route: OpenAIChat.route.with({ limits: { context: 200_000, autoCompactTokens: 10_000 } }),
      })
      requests.length = 0
      responses = [
        fragmentFixture("text", "memory-auto-summary", ["Short model summary."]).completeEvents,
        fragmentFixture("text", "memory-auto-continue", ["Continued the investigation."]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue now" }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.map((request) => request.querySource)).toEqual(["compact", "repl_main_thread"])
      expect((yield* session.context(sessionID))[0]).toMatchObject({
        type: "compaction",
        reason: "auto",
        recent: "",
        summary: "Short model summary.",
      })
    }),
  )

  it.effect("preserves the current boundary when stale Session Memory falls back to an incomplete model summary", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      const memory = yield* sessionMemoryFixture("Cached implementation state.")
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "memory-failure-before", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the investigation" }), resume: false })
      yield* session.resume(sessionID)
      yield* memory.summarize(sessionID)
      requests.length = 0
      yield* session.compact({ sessionID })
      expect(requests).toHaveLength(0)
      const before = yield* session.context(sessionID)
      requests.length = 0
      response = [LLMEvent.textDelta({ id: "incomplete-memory-summary", text: "Partial summary" })]
      expect(Exit.isFailure(yield* session.compact({ sessionID }).pipe(Effect.exit))).toBeTrue()
      expect(requests).toHaveLength(1)
      const after = yield* session.context(sessionID)
      expect(after.filter((message) => !message.metadata?.compactionFailure)).toEqual(before)
      expect(after.filter((message) => message.metadata?.compactionFailure)).toHaveLength(1)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toEqual(after)
    }),
  )

  for (const compact of ["committed", "failed"] as const) {
    it.effect(`memory fork at the tool boundary after a ${compact} compact`, () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        response = fragmentFixture("text", "prior-result", ["Verified scope"]).completeEvents
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Remember the scope" }), resume: false })
        yield* session.resume(sessionID)
        const runner = yield* sessionMemoryFixture("Notes from before compact")
        const fs = yield* FSUtil.Service
        streamGate = yield* Deferred.make<void>()
        streamStarted = yield* Deferred.make<void>()
        streamGateQuerySource = "session_memory"
        const old = yield* runner.summarize(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(streamStarted)
        const first = requests.find((request) => request.querySource === "session_memory")!
        const draft = /Use the Edit tool with path: (.+)/.exec(userTexts(first).at(-1) ?? "")![1]!.trim()
        const destination = path.join(path.dirname(draft), "summary.md")
        const previous = yield* fs.readFileStringSafe(destination)
        response = compact === "committed"
          ? fragmentFixture("text", "replacement-summary", ["Keep the verified scope."]).completeEvents
          : [LLMEvent.textDelta({ id: "partial-summary", text: "Partial" })]
        const result = yield* runner.compact({ sessionID, reason: "auto", customInstructions: "Preserve verified scope." }).pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(compact === "committed")
        yield* Deferred.succeed(streamGate, undefined)
        yield* Fiber.join(old)
        expect(yield* fs.exists(draft)).toBe(false)
        if (compact === "failed") {
          expect(requests.filter((request) => request.querySource === "session_memory")).toHaveLength(2)
          expect(yield* fs.readFileString(destination)).toContain("Notes from before compact")
          return
        }
        expect(requests.filter((request) => request.querySource === "session_memory")).toHaveLength(1)
        expect(yield* fs.readFileStringSafe(destination)).toEqual(previous)

        yield* sessionMemoryFixture("Verified notes after compact")
        yield* runner.summarize(sessionID)
        expect(requests.filter((request) => request.querySource === "session_memory")).toHaveLength(3)
        const published = yield* fs.readFileString(destination)
        expect(published).toContain("Verified notes after compact")
        expect(published).not.toContain("Notes from before compact")
      }), 30_000)
  }

  it.effect("waits for an active Claude Session Memory extraction before compacting", () =>
    Effect.gen(function* () {
      yield* setup
      yield* seedCompactionHistory
      yield* sessionMemoryFixture("Existing Session Memory content.")
      autoMemoryEnabled = true
      const session = yield* SessionV2.Service
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()
      streamGateQuerySource = "session_memory"
      const compactDone = yield* Deferred.make<void>()
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "session-memory-wait-parent" }),
          LLMEvent.textDelta({ id: "session-memory-wait-parent", text: "Parent complete" }),
          LLMEvent.textEnd({ id: "session-memory-wait-parent" }),
          LLMEvent.stepFinish({
            index: 0,
            reason: "stop",
            usage: {
              inputTokens: 11_000,
              nonCachedInputTokens: 11_000,
              outputTokens: 20,
              reasoningTokens: 0,
              cacheReadInputTokens: 0,
            },
          }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        fragmentFixture("text", "session-memory-wait-auto", ["No memory"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Long running turn" }), resume: false })
      yield* session.resume(sessionID)
      yield* Deferred.await(streamStarted)

      yield* session
        .compact({ sessionID })
        .pipe(Effect.ensuring(Deferred.succeed(compactDone, undefined)), Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(compactDone)).toBeFalse()

      yield* Deferred.succeed(streamGate, undefined)
      yield* Deferred.await(compactDone)
      expect((yield* session.context(sessionID))[0]).toMatchObject({
        type: "compaction",
        summary: expect.stringContaining("Existing Session Memory content."),
      })
      expect(requests.filter((request) => request.querySource === "compact")).toHaveLength(0)
    }),
  )

  it.effect("restores plan mode instructions after compaction and durable replay", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ agent: "plan" })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)

      response = fragmentFixture("text", "text-before-plan-compact", ["Earlier plan work"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Plan the implementation" }), resume: false })
      yield* session.resume(sessionID)

      requests.length = 0
      response = fragmentFixture("text", "text-plan-summary", ["## Objective\n- Preserve plan work"]).completeEvents
      yield* session.compact({ sessionID })

      const beforeReplay = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(beforeReplay).toMatchObject([
        {
          text: expect.stringContaining("Plan mode is active"),
          metadata: {
            compactionAttachment: {
              type: "plan_mode",
              reminderType: "full",
              isSubAgent: false,
              planExists: false,
            },
          },
        },
      ])

      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
        beforeReplay,
      )

      requests.length = 0
      response = fragmentFixture("text", "text-after-plan-compact", ["Continued planning"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue planning" }), resume: false })
      yield* session.resume(sessionID)

      const texts = userTexts(requests[0]!).join("\n")
      expect(texts).toContain("## Objective\n- Preserve plan work")
      expect(texts).toContain("Plan mode is active")
      expect(texts).toContain("No plan file exists yet. You should create your plan at")
      expect(texts).toContain("### Phase 5: Call plan_exit")
    }),
  )

  it.effect("persists Claude plan entry and one exit reminder across the Stodex agent switch", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.switchAgent({ sessionID, agent: "plan" })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Plan this change" }), resume: false })
      response = fragmentFixture("text", "text-plan-entry", ["Planning"]).completeEvents

      yield* session.resume(sessionID)

      expect(userTexts(requests[0]!).join("\n")).toContain("Plan mode is active")
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.planMode,
        ),
      ).toMatchObject([{ metadata: { modelVisible: true, planMode: { type: "plan_mode", reminderType: "full" } } }])

      yield* session.switchAgent({ sessionID, agent: "build" })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Implement the plan" }), resume: false })
      requests.length = 0
      response = fragmentFixture("text", "text-plan-exit", ["Implementing"]).completeEvents
      yield* session.resume(sessionID)

      expect(userTexts(requests[0]!).join("\n")).toContain("## Exited Plan Mode")
      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.planMode,
      )
      expect(beforeReplay.map((message) => message.metadata?.planMode)).toMatchObject([
        { type: "plan_mode", reminderType: "full" },
        { type: "plan_mode_exit" },
      ])

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.planMode,
        ),
      ).toEqual(beforeReplay)

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue implementation" }), resume: false })
      requests.length = 0
      response = fragmentFixture("text", "text-after-plan-exit", ["Continued"]).completeEvents
      yield* session.resume(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.planMode,
        ),
      ).toHaveLength(2)
    }),
  )

  it.effect("restores async agent status after compaction and durable replay", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const running = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(running, undefined))
      yield* jobs.start({
        id: "ses_async_running",
        type: "task",
        title: "Inspect runtime",
        metadata: {
          parentSessionId: sessionID,
          background: true,
          progressSummary: "Reading the runner",
        },
        run: Deferred.await(running).pipe(Effect.as("done")),
      })
      yield* jobs.start({
        id: "ses_async_completed",
        type: "task",
        title: "Review compact",
        metadata: { parentSessionId: sessionID, background: true },
        run: Effect.succeed("reviewed"),
      })
      yield* jobs.wait({ id: "ses_async_completed" })
      yield* jobs.start({
        id: "ses_async_failed",
        type: "task",
        title: "Run verification",
        metadata: { parentSessionId: sessionID, background: true },
        run: Effect.fail(new Error("Provider unavailable")),
      })
      yield* jobs.wait({ id: "ses_async_failed" })
      yield* jobs.start({
        id: "ses_async_retrieved",
        type: "task",
        title: "Retrieved task",
        metadata: { parentSessionId: sessionID, background: true, retrieved: true },
        run: Effect.succeed("retrieved"),
      })
      yield* jobs.wait({ id: "ses_async_retrieved" })
      yield* jobs.start({
        id: "ses_async_other_parent",
        type: "task",
        title: "Other parent task",
        metadata: { parentSessionId: otherSessionID, background: true },
        run: Effect.succeed("other"),
      })
      yield* jobs.wait({ id: "ses_async_other_parent" })

      response = fragmentFixture("text", "text-before-agent-compact", ["Earlier work"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Coordinate agents" }), resume: false })
      yield* session.resume(sessionID)

      requests.length = 0
      response = fragmentFixture("text", "text-agent-summary", ["## Objective\n- Preserve agent work"]).completeEvents
      yield* session.compact({ sessionID })

      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.compactionAttachmentPart === undefined,
      )
      expect(
        beforeReplay.flatMap((message) => {
          const attachment = message.metadata?.compactionAttachment
          return typeof attachment === "object" &&
            attachment !== null &&
            "type" in attachment &&
            attachment.type === "task_status"
            ? [attachment]
            : []
        }),
      ).toMatchObject([
        { taskId: "ses_async_running", status: "running" },
        { taskId: "ses_async_completed", status: "completed" },
        { taskId: "ses_async_failed", status: "failed", deltaSummary: "Provider unavailable" },
      ])

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.compactionAttachmentPart === undefined,
        ),
      ).toEqual(beforeReplay)

      requests.length = 0
      response = fragmentFixture("text", "text-after-agent-compact", ["Continued"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue coordinating" }), resume: false })
      yield* session.resume(sessionID)

      const texts = userTexts(requests[0]!).join("\n")
      expect(texts).toContain(
        'Background agent "Inspect runtime" (ses_async_running) is still running. Progress: Reading the runner',
      )
      expect(texts).toContain("Read the output file to retrieve the result: /transcripts/ses_async_completed.jsonl")
      expect(texts).toContain("Delta: Provider unavailable")
      expect(texts).not.toContain("Retrieved task")
      expect(texts).not.toContain("Other parent task")
    }),
  )

  // These contracts use the production Local coordinator, Location map, permissions and tools.
  // The provider boundary remains controlled; the older taskIt fixture is unchanged.
  const taskAcceptance = taskAcceptanceIt.effect
  taskAcceptance("keeps the complete Responses input prefix across tool turns and resume with an unchanged checklist", () => Effect.gen(function* () {
    yield* setupTaskNotification
    const session = yield* SessionV2.Service
    const tasks = yield* TaskStore.Service
    const scope = yield* tasks.forSession(sessionID)
    yield* Effect.addFinalizer(() => tasks.removeList(scope.listID).pipe(Effect.asVoid))
    const task = yield* tasks.create({ listID: scope.listID, subject: "Verify the remaining cases", description: "Check output",
      status: "in_progress", blocks: [], blockedBy: [] })
    responses = [
      ...["one", "two"].map(id => [LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id, name: "TaskList", input: {} }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]),
      fragmentFixture("text", "final", ["Checked"]).completeEvents,
    ]
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Check the cases" }), resume: false })
    yield* session.resume(sessionID)
    responses = undefined
    response = fragmentFixture("text", "again", ["Continuing"]).completeEvents
    yield* replaySessionProjection(sessionID)
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
    yield* session.resume(sessionID)
    const turns = requests.filter(request => request.querySource === "repl_main_thread")
    expect(turns).toHaveLength(4)
    const bodies = yield* Effect.forEach(turns, request => protocol.body.from(request))
    for (const [index, body] of bodies.entries()) {
      expect(body.prompt_cache_key).toBe(sessionID)
      expect(JSON.stringify(body.input).split("Saved in-progress tasks")).toHaveLength(2)
      if (!index) continue
      const previous = bodies[index - 1]!
      expect(body.tools).toEqual(previous.tools)
      expect(JSON.stringify(body.input.slice(0, previous.input.length))).toBe(JSON.stringify(previous.input))
    }
    yield* tasks.update({ listID: scope.listID, taskID: task.id, updates: { status: "completed" } })
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recheck the list" }), resume: false })
    yield* session.resume(sessionID)
    expect(userTexts(requests.at(-1)!).join("\n")).not.toContain("Verify the remaining cases")
    expect(JSON.stringify(yield* session.context(sessionID))).not.toContain("Saved in-progress tasks")
  }), 30_000)
  taskAcceptance("refreshes native in-progress tasks after a verified item is marked complete", () => Effect.gen(function* () {
    yield* setupTaskNotification
    const session = yield* SessionV2.Service
    const tasks = yield* TaskStore.Service
    const scope = yield* tasks.forSession(sessionID)
    const listID = scope.listID
    yield* Effect.addFinalizer(() => tasks.removeList(listID).pipe(Effect.asVoid))
    const definition = { listID, description: "Regression checks pass", status: "in_progress" as const, blocks: [], blockedBy: [] }
    const verified = yield* tasks.create({ ...definition, subject: "Verified implementation" })
    const remaining = yield* tasks.create({ ...definition, subject: "Unfinished report" })
    yield* tasks.create({ ...definition, subject: "Internal marker", metadata: { _internal: true } })
    runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
    responses = [
      [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "mark-verified", name: "TaskUpdate", input: { taskId: verified.id, status: "completed" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ],
      fragmentFixture("text", "progress", ["Implementation verified"]).completeEvents,
    ]
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Report progress" }), resume: false })
    yield* session.resume(sessionID)
    const reminders = requests.filter(request => request.querySource === "repl_main_thread")
      .map(request => userTexts(request).find(text => text.includes("Saved in-progress tasks")))
    expect(reminders).toHaveLength(2)
    expect(reminders[0]).toContain("Verified implementation")
    expect(reminders[0]).not.toContain("Internal marker")
    expect(reminders[1]).toContain("Unfinished report")
    expect(reminders[1]).not.toContain("Verified implementation")
    expect((yield* tasks.get({ listID, taskID: verified.id }))?.status).toBe("completed")
    expect((yield* tasks.get({ listID, taskID: remaining.id }))?.status).toBe("in_progress")
    expect(JSON.stringify(yield* session.context(sessionID))).not.toContain("Saved in-progress tasks")

    responses = undefined
    response = fragmentFixture("text", "no-tracking", ["Acknowledged"]).completeEvents
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Read only", tools: { TaskUpdate: false } }), resume: false })
    yield* session.resume(sessionID)
    expect(userTexts(requests.at(-1)!).join("\n")).not.toContain("Saved in-progress tasks")
  }), 30_000)
  for (const selection of ["explicit", "default"] as const) {
  taskAcceptance(`ordinary fork retains the ${selection} catalog alias when its API ID names another model`, () => Effect.gen(function* () {
    const previous = Object.fromEntries(["STODEX_FORK_SUBAGENT", "STODEX_DISABLE_BACKGROUND_TASKS"].map(key => [key, process.env[key]]))
    process.env.STODEX_FORK_SUBAGENT = "1"
    process.env.STODEX_DISABLE_BACKGROUND_TASKS = "1"
    yield* Effect.addFinalizer(() => Effect.sync(() => Object.entries(previous).forEach(([key, value]) => {
      if (value === undefined) { delete process.env[key]; return }
      process.env[key] = value
    })))
    yield* setup
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const locations = yield* LocationServiceMap.Service
    const jobs = yield* BackgroundJob.Service
    const store = yield* SessionStore.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
    const catalog = yield* Catalog.Service.pipe(Effect.provide(locations.get(location)))
    const reference = { id: ModelV2.ID.make("selected-alias"), providerID: ProviderV2.ID.make("fake"), variant: ModelV2.VariantID.make("high") }
    yield* database.db.update(SessionTable).set({ directory: location.directory, model: selection === "explicit" ? reference : null }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    yield* catalog.transform(draft => {
      draft.model.update(reference.providerID, reference.id, value => {
        value.api = { type: "aisdk", package: "@ai-sdk/openai-compatible", url: "https://fake.example/v1", id: ModelV2.ID.make("replacement") }
        value.variants = [{ id: reference.variant, headers: { "x-selected-variant": "high" }, body: {} }]
      })
      draft.model.update(reference.providerID, ModelV2.ID.make("replacement"), () => {})
    })
    const selected = yield* catalog.model.get(reference.providerID, reference.id)
    if (!selected) return yield* Effect.die("Alias fixture missing")
    currentModel = yield* SessionRunnerModel.resolve(yield* session.get(sessionID), selected)
    runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
    routedResponses = new Map([
      ["repl_main_thread", [
        [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "alias-fork", name: "Task", input: { name: "alias-probe", description: "Inspect alias", prompt: "Report the inherited context", subagent_type: "fork" } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
        fragmentFixture("text", "alias-main-final", ["Done"]).completeEvents,
      ]],
      [`agent:builtin:${AgentV2.defaultID}` as const, [fragmentFixture("text", "alias-child-final", ["Child complete"]).completeEvents]],
    ])
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fork with my current model" }), resume: false })
    yield* session.resume(sessionID)
    const launch = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content : []).find(part => part.type === "tool" && part.id === "alias-fork")
    expect(launch).toMatchObject({ state: { status: "completed" } })
    const job = yield* waitForTaskJob(jobs, sessionID)
    const child = yield* store.get(SessionV2.ID.make(String(job.metadata?.sessionId)))
    expect(child?.model).toEqual(selection === "explicit" ? reference : { id: reference.id, providerID: reference.providerID, variant: ModelV2.VariantID.make("default") })
    const childRequest = requests.find(request => request.querySource === `agent:builtin:${AgentV2.defaultID}`)
    expect(childRequest?.model).toBe(currentModel)
    expect(String(childRequest?.model.id)).toBe("replacement")
  }))
  }

  taskAcceptance("workflow completion admission automatically wakes its idle host and persists one summary", () => Effect.gen(function* () {
    yield* setupTaskNotification
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const execution = yield* SessionExecution.Service
    yield* insertSession(otherSessionID)
    yield* SessionInput.admit(database.db, events, {
      id: SessionMessage.ID.make("msg_unrelated_pending_user"), sessionID: otherSessionID,
      prompt: Prompt.make({ text: "Unrelated session work" }), delivery: "queue",
    })
    expect((yield* execution.active).size).toBe(0)
    const input = {
      id: SessionMessage.ID.make("msg_workflow_notification_completion_autowake"), sessionID,
      prompt: Prompt.make({ text: TaskNotification.render({
        taskID: "local-task-manager", status: "completed", summary: "Workflow completed",
        outputFile: "/project/result.md", result: "Implemented the task board; all 12 checks passed.",
      }) }),
      delivery: "queue" as const,
      metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
      provenance: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
    }
    streamStarted = yield* Deferred.make<void>()
    streamGate = yield* Deferred.make<void>()
    streamGateQuerySource = "repl_main_thread"
    routedResponses = new Map([["repl_main_thread", [fragmentFixture("text", "workflow-summary", [
      "The task board is implemented and all 12 checks passed. Results are in result.md.",
    ]).completeEvents]]])

    // Production EventV2 publication is the only wake source in this test.
    const admitted = yield* SessionInput.admit(database.db, events, input)
    yield* Deferred.await(streamStarted)
    expect((yield* execution.active).has(sessionID)).toBe(true)
    expect((yield* execution.active).has(otherSessionID)).toBe(false)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.tools).toEqual([])
    expect(userTexts(requests[0]!)).toContain(`A background workflow reported an event:\n${input.prompt.text}`)
    expect((yield* SessionInput.admit(database.db, events, input)).admittedSeq).toBe(admitted.admittedSeq)
    yield* Deferred.succeed(streamGate, undefined)
    yield* execution.wait(sessionID)

    const context = yield* session.context(sessionID)
    expect(context.filter(message => message.type === "assistant").flatMap(message =>
      message.content.flatMap(part => part.type === "text" ? [part.text] : []))).toEqual([
        "The task board is implemented and all 12 checks passed. Results are in result.md.",
      ])
    expect(context.find(message => message.id === input.id)?.metadata).toEqual(input.provenance)
    expect((yield* execution.active).size).toBe(0)
    expect(yield* SessionInput.hasPending(database.db, sessionID, "queue")).toBe(false)
    expect(yield* SessionInput.hasPending(database.db, otherSessionID, "queue")).toBe(true)
    expect(yield* session.context(otherSessionID)).toEqual([])
    expect(hookInputs).toHaveLength(0)

    yield* SessionInput.admit(database.db, events, input)
    yield* Effect.yieldNow
    yield* execution.wait(sessionID)
    expect(requests).toHaveLength(1)
    expect(yield* session.context(sessionID)).toEqual(context)
    expect((yield* execution.active).size).toBe(0)
  }))

  taskAcceptance("ordinary client mode survives durable replay and ignores task notifications", () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const initial = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interactive request", execution: { interactive: true } }), resume: false })
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(true)
    yield* SessionInput.admit(database.db, events, {
      id: SessionMessage.ID.create(), sessionID, prompt: Prompt.make({ text: "Background notification" }), delivery: "steer",
      metadata: { origin: { kind: "task-notification" } },
    })
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(true)
    yield* database.db.update(SessionTable).set({ metadata: {} }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    yield* replaySessionProjection(sessionID)
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(true)
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Headless request" }), resume: false })
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(false)
    yield* session.prompt({ id: initial.id, sessionID, prompt: initial.prompt, resume: false })
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(false)
    yield* database.db.update(SessionTable).set({ metadata: {} }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    yield* replaySessionProjection(sessionID)
    expect((yield* session.get(sessionID)).metadata?.interactive).toBe(false)
  }))
  for (const contextMode of ["fresh", "fork"] as const) {
    for (const thinking of [{ type: "disabled" }, { type: "enabled", budgetTokens: 2048 }] as const) {
    for (const compact of [false, true]) {
      taskAcceptance(
        `ordinary Task context ${contextMode}: ${compact ? "compacted" : "restored"} follow-up, thinking ${thinking.type}`,
        () =>
          Effect.gen(function* () {
            const previousFork = process.env.STODEX_FORK_SUBAGENT
            const previousBackground = process.env.STODEX_DISABLE_BACKGROUND_TASKS
            process.env.STODEX_FORK_SUBAGENT = "1"
            process.env.STODEX_DISABLE_BACKGROUND_TASKS = "1"
            yield* Effect.addFinalizer(() => Effect.sync(() => {
              if (previousFork === undefined) delete process.env.STODEX_FORK_SUBAGENT
              else process.env.STODEX_FORK_SUBAGENT = previousFork
              if (previousBackground === undefined) delete process.env.STODEX_DISABLE_BACKGROUND_TASKS
              else process.env.STODEX_DISABLE_BACKGROUND_TASKS = previousBackground
            }))
            yield* setup
            const session = yield* SessionV2.Service
            const database = yield* Database.Service
            const locations = yield* LocationServiceMap.Service
            const jobs = yield* BackgroundJob.Service
            const execution = yield* SessionExecution.Service
            const store = yield* SessionStore.Service
            const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
            yield* database.db
              .update(SessionTable)
              .set({
                directory: location.directory,
                model: { id: "fake-model", providerID: "fake" },
              })
              .where(eq(SessionTable.id, sessionID))
              .run()
              .pipe(Effect.orDie)
            const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
            const catalog = yield* Catalog.Service.pipe(Effect.provide(locations.get(location)))
            yield* catalog.transform((draft) => {
              for (const id of ["fake-model", "replacement"])
                draft.model.update(ProviderV2.ID.make("fake"), ModelV2.ID.make(id), () => {})
            })
            yield* agents.transform((draft) => {
              draft.update(AgentV2.defaultID, (agent) => {
                agent.system = "PARENT_ROLE_ONLY"
              })
              draft.update(AgentV2.ID.make("general"), (agent) => {
                agent.mode = "subagent"
                agent.system = "CHILD_ROLE_ONLY"
                agent.model = { id: ModelV2.ID.make("replacement"), providerID: ProviderV2.ID.make("fake") }
              })
            })
            runPermissionRequestHook = () =>
              Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
            const childSource =
              contextMode === "fresh" ? "agent:builtin:general" : (`agent:builtin:${AgentV2.defaultID}` as const)
            const completedProbe = yield* Deferred.make<void>()
            const releaseProbe = yield* Deferred.make<void>()
            const registry = yield* ToolRegistry.Service.pipe(Effect.provide(locations.get(location)))
            yield* registry.register({
              ContextProbe: Tool.make({
                description: "Inspect context snapshot tool pairing",
                input: Schema.Struct({ wait: Schema.Boolean }),
                output: Schema.String,
                execute: (input) =>
                  (input.wait ? Deferred.await(releaseProbe) : Effect.void).pipe(Effect.as("REAL_PARENT_TOOL_RESULT")),
              }),
              ForbiddenContextProbe: Tool.make({
                description: "Verify parent tool restrictions survive delegation and resume",
                input: Schema.Struct({}),
                output: Schema.String,
                execute: () => Effect.succeed("FORBIDDEN_PARENT_TOOL_RESULT"),
              }),
            })
            const events = yield* EventV2.Service
            const unsubscribe = yield* events.listen((event) => {
              if (event.type !== SessionEvent.Tool.Success.type) return Effect.void
            const data = event.data as typeof SessionEvent.Tool.Success.data.Type
              return data.sessionID === sessionID && data.callID === "completed-context-probe"
                ? Deferred.succeed(completedProbe, undefined).pipe(Effect.asVoid)
                : Effect.void
            })
            yield* Effect.addFinalizer(() => unsubscribe)
            routedResponses = new Map([
              [
                "repl_main_thread",
                [fragmentFixture("text", "context-parent-finished", ["The task result is available."]).completeEvents],
              ],
              [
                childSource,
                [fragmentFixture("text", "context-child-finished", ["Inspected src/parser.ts."]).completeEvents],
              ],
            ])
            // Fork must observe already received text without ending that stream chunk.
            routedResponseStreams = new Map([
              [
                "repl_main_thread",
                [
                  Stream.fromIterable([
                    LLMEvent.stepStart({ index: 0 }),
                    LLMEvent.reasoningStart({
                      id: "open-parent-reasoning",
                      providerMetadata: { openai: { itemId: "open-reasoning-item" } },
                    }),
                    LLMEvent.reasoningDelta({ id: "open-parent-reasoning", text: "CURRENT_PARENT_REASONING" }),
                    LLMEvent.textStart({ id: "open-parent-text" }),
                    LLMEvent.textDelta({ id: "open-parent-text", text: "CURRENT_PARENT_TEXT" }),
                    LLMEvent.toolCall({
                      id: "completed-context-probe",
                      name: "ContextProbe",
                      input: { wait: false },
                      providerMetadata: { openai: { itemId: "open-function-item" } },
                    }),
                  ]).pipe(
                    Stream.concat(
                      Stream.fromEffect(Deferred.await(completedProbe)).pipe(
                        Stream.flatMap(() =>
                          Stream.fromIterable([
                            LLMEvent.toolCall({
                              id: "running-context-probe",
                              name: "ContextProbe",
                              input: { wait: true },
                            }),
                            LLMEvent.toolCall({
                              id: "context-task",
                              name: "Task",
                              input: {
                                name: "parser-context",
                                description: "Inspect parser",
                                prompt: "ASSIGNED_TASK_ONLY: inspect src/parser.ts",
                                subagent_type: contextMode === "fresh" ? "general" : "fork",
                              },
                            }),
                          ]),
                        ),
                      ),
                    ),
                    Stream.concat(
                      Stream.fromEffect(
                        waitForRequestCount(2).pipe(Effect.andThen(Deferred.succeed(releaseProbe, undefined))),
                      ).pipe(
                        Stream.flatMap(() =>
                          Stream.fromIterable([
                            LLMEvent.reasoningDelta({ id: "open-parent-reasoning", text: "_CONTINUED_WITHOUT_DAMAGE" }),
                            LLMEvent.reasoningEnd({
                              id: "open-parent-reasoning",
                              providerMetadata: {
                                openai: { itemId: "open-reasoning-item", reasoningEncryptedContent: "finished" },
                              },
                            }),
                            LLMEvent.textDelta({ id: "open-parent-text", text: "_CONTINUED_WITHOUT_DAMAGE" }),
                            LLMEvent.textEnd({ id: "open-parent-text" }),
                            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                            LLMEvent.finish({ reason: "tool-calls" }),
                          ]),
                        ),
                      ),
                    ),
                  ),
                ],
              ],
            ])
            yield* session.prompt({
              sessionID,
              prompt: Prompt.make({
                text: "PARENT_PRIVATE_HISTORY: coordinate unrelated work, then delegate the parser task.",
                execution: { thinking, effort: "low" },
                tools: { ForbiddenContextProbe: false },
              }),
              resume: false,
            })
            yield* session.resume(sessionID)
            const launch = (yield* session.context(sessionID))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "context-task")
            expect(launch).toMatchObject({ state: { status: "completed", structured: { status: "completed" } } })
            const job = yield* waitForTaskJob(jobs, sessionID)
            const childID = SessionV2.ID.make(String(job.metadata?.sessionId))
            yield* execution.wait(sessionID)
            const child = requests.find((request) => request.querySource === childSource)
            if (!child) return yield* Effect.die("No child provider request")
            const parent = requests.find((request) => request.querySource === "repl_main_thread")!
            expect(parent.tools.map((tool) => tool.name)).toContain("ContextProbe")
            expect(parent.tools.map((tool) => tool.name)).not.toContain("ForbiddenContextProbe")
            expect(child.tools.map((tool) => tool.name)).toContain("ContextProbe")
            expect(child.tools.map((tool) => tool.name)).not.toContain("ForbiddenContextProbe")
            expect(child.tools.find((tool) => tool.name === "Task")!.inputSchema.properties)
              .not.toHaveProperty("run_in_background")
            expect(String(child.model.id)).toBe(contextMode === "fresh" ? "replacement" : "fake-model")
            expect(child.system.map((part) => part.text).join("\n")).toContain(
              contextMode === "fresh" ? "CHILD_ROLE_ONLY" : "PARENT_ROLE_ONLY",
            )
            expect(child.system.map((part) => part.text).join("\n")).not.toContain(
              contextMode === "fresh" ? "PARENT_ROLE_ONLY" : "CHILD_ROLE_ONLY",
            )
            expect(child.effort).toBe(contextMode === "fresh" ? undefined : "low")
            expect(child.thinking).toEqual(requests.find((request) => request.querySource === "repl_main_thread")!.thinking)
            if (contextMode === "fork")
              expect(child.tools.map((tool) => tool.name).sort()).toEqual(
                requests.find((request) => request.querySource === "repl_main_thread")!.tools.map((tool) => tool.name).sort())
            expect(userTexts(child).join("\n")).toContain("ASSIGNED_TASK_ONLY")
            expect(JSON.stringify(child.messages).includes("PARENT_PRIVATE_HISTORY")).toBe(contextMode === "fork")
            expect(JSON.stringify(child.messages).includes("CURRENT_PARENT_TEXT")).toBe(contextMode === "fork")
            expect(JSON.stringify(child.messages).includes("CURRENT_PARENT_REASONING")).toBe(contextMode === "fork")
            expect(JSON.stringify(child.messages)).not.toContain("open-reasoning-item")
            expect(JSON.stringify(child.messages).includes("REAL_PARENT_TOOL_RESULT")).toBe(contextMode === "fork")
            const calls = child.messages.flatMap((message) =>
              message.content.filter((part) => part.type === "tool-call"),
            )
            const results = child.messages.flatMap((message) =>
              message.content.filter((part) => part.type === "tool-result"),
            )
            expect(results.map((part) => part.id).sort()).toEqual(calls.map((part) => part.id).sort())
            if (contextMode === "fork") {
              expect(calls.map((part) => part.id)).toEqual([
                "completed-context-probe",
                "running-context-probe",
                "context-task",
              ])
              expect(JSON.stringify(results.find((part) => part.id === "running-context-probe"))).toContain(
                "still running",
              )
            }
            expect(
              (yield* session.context(sessionID))
                .flatMap((message) => (message.type === "assistant" ? message.content : []))
                .some((part) => part.type === "text" && part.text === "CURRENT_PARENT_TEXT_CONTINUED_WITHOUT_DAMAGE"),
            ).toBe(true)
            expect((yield* store.forkTranscript(childID))?.contextMode).toBe(contextMode)
            const runner = yield* SessionRunner.Service.pipe(Effect.provide(locations.get(location)))
            if (compact) {
              routedResponses.set("compact", [
                fragmentFixture("text", "context-summary", [
                  "The assigned parser review finished; verify callers next.",
                ]).completeEvents,
              ])
              yield* session.compact({ sessionID: childID })
              expect((yield* session.context(childID))[0]?.type).toBe("compaction")
            }
            yield* runner.releaseCacheSafeParams(childID)
            routedResponses.set("repl_main_thread", [
              [
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.toolCall({
                  id: "context-followup",
                  name: "SendMessage",
                  input: {
                    to: childID,
                    summary: "Check callers",
                    message: "FOLLOWUP_TASK_ONLY: verify parser callers.",
                  },
                }),
                LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                LLMEvent.finish({ reason: "tool-calls" }),
              ],
              fragmentFixture("text", "context-followup-parent", ["The review is complete."]).completeEvents,
            ])
            routedResponses.set(childSource, [
              fragmentFixture("text", "context-followup-child", ["Parser callers verified."]).completeEvents,
            ])
            yield* session.prompt({
              sessionID,
              prompt: Prompt.make({ text: "NEW_PARENT_PRIVATE_HISTORY. Ask the same agent to verify callers." }),
              resume: false,
            })
            yield* session.resume(sessionID)
            const next = (yield* jobs.list()).find((item) => item.id !== job.id && item.metadata?.sessionId === childID)
            if (!next) return yield* Effect.die("Follow-up did not retain the child")
            expect(next.metadata?.background).toBe(true)
            expect((yield* jobs.wait({ id: next.id })).info?.status).toBe("completed")
            yield* execution.wait(sessionID)
            const continued = requests.findLast((request) => request.querySource === childSource)
            if (!continued) return yield* Effect.die("No continued child request")
            expect(continued.model.id).toBe(child.model.id)
            expect(continued.thinking).toEqual(child.thinking)
            expect(continued.tools.map((tool) => tool.name)).toContain("ContextProbe")
            expect(continued.tools.map((tool) => tool.name)).not.toContain("ForbiddenContextProbe")
            expect(continued.tools.map((tool) => tool.name).sort()).toEqual(child.tools.map((tool) => tool.name).sort())
            expect(continued.tools.find((tool) => tool.name === "Task")!.inputSchema)
              .toEqual(child.tools.find((tool) => tool.name === "Task")!.inputSchema)
            expect(continued.tools.find((tool) => tool.name === "Task")!.inputSchema.properties)
              .not.toHaveProperty("run_in_background")
            expect((yield* store.forkTranscript(childID))?.background).toBe(false)
            expect(continued.system.map((part) => part.text).join("\n")).toContain(
              contextMode === "fresh" ? "CHILD_ROLE_ONLY" : "PARENT_ROLE_ONLY",
            )
            expect(JSON.stringify(continued.messages)).not.toContain("NEW_PARENT_PRIVATE_HISTORY")
            expect(JSON.stringify(continued.messages).includes("PARENT_PRIVATE_HISTORY")).toBe(
              contextMode === "fork" && !compact,
            )
            expect(userTexts(continued).join("\n")).toContain("FOLLOWUP_TASK_ONLY")
            expect((yield* store.forkTranscript(childID))?.contextMode).toBe(contextMode)
          }),
        { timeout: 20_000 },
      )
    }
  }
  }

  for (const scenario of ["followup", "named-followup", "followup-retry", "ownership", "active-followup", "cancel-steers", "model-stop-resume", "user-stop-resume", "provider-error", "empty-result", "sync-success", "sync-provider-error", "sync-empty-result"] as const) {
    taskAcceptance(`ordinary Task v3 acceptance: ${scenario}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const execution = yield* SessionExecution.Service
      const database = yield* Database.Service
      const locations = yield* LocationServiceMap.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
      const synchronous = scenario.startsWith("sync-")
      const providerFailure = scenario.endsWith("provider-error")
      const emptyResult = scenario.endsWith("empty-result")
      yield* database.db.update(SessionTable).set({ directory: location.directory })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
      yield* agents.transform((draft) => draft.update(AgentV2.ID.make("general"), (agent) => {
        agent.mode = "subagent"
      }))
      runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
      if (scenario === "ownership" || scenario === "active-followup" || scenario === "cancel-steers" || scenario === "model-stop-resume" || scenario === "user-stop-resume") {
        streamGate = yield* Deferred.make<void>()
        streamStarted = yield* Deferred.make<void>()
        streamGateQuerySource = "agent:builtin:general"
      }
      routedResponses = new Map([
        ["repl_main_thread", [[
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "acceptance-task", name: "Task", input: {
            name: "parser-review",
            prompt: "Find the parser entry point",
            description: "Inspect parser",
            subagent_type: "general",
            run_in_background: !synchronous,
          } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ], fragmentFixture("text", "acceptance-parent", ["Delegated parser inspection."]).completeEvents]],
        ["agent:builtin:general", [providerFailure
          ? [LLMEvent.stepStart({ index: 0 }), LLMEvent.providerError({ message: "Acceptance provider failure" })]
          : emptyResult
            ? [LLMEvent.stepStart({ index: 0 }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" })]
            : fragmentFixture("text", "acceptance-child", ["The entry point is src/parser.ts."]).completeEvents]],
      ])
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Delegate the parser review" }), resume: false })
      yield* session.resume(sessionID)
      const launch = (yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "acceptance-task")
      expect(launch).toMatchObject({ state: { status: synchronous && (providerFailure || emptyResult) ? "error" : "completed" } })
      const job = yield* waitForTaskJob(jobs, sessionID)
      expect(typeof job.metadata?.sessionId).toBe("string")
      const childID = SessionV2.ID.make(String(job.metadata?.sessionId))
      if (scenario === "active-followup" || scenario === "cancel-steers" || scenario === "model-stop-resume" || scenario === "user-stop-resume") {
        yield* Deferred.await(streamStarted!)
        routedResponses = new Map([
          ["repl_main_thread", [[
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "active-followup", name: "SendMessage", input: {
              to: childID, summary: "Check parser callers", message: "Verify the callers before finishing.",
            } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
          ], fragmentFixture("text", "active-followup-parent", ["Requested caller verification."]).completeEvents]],
          ["agent:builtin:general", [fragmentFixture("text", "active-followup-child", ["Verified entry point and callers."]).completeEvents]],
        ])
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Add caller verification to this task" }), resume: false })
        yield* session.resume(sessionID)
        const followup = (yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === "active-followup")
        expect(followup).toMatchObject({ state: { status: "completed", structured: {
          success: true, agentId: childID, taskID: job.id,
        } } })
        if (followup?.type !== "tool" || followup.state.status !== "completed") return yield* Effect.die("Follow-up was rejected")
        const inputID = SessionMessage.ID.make(String(followup.state.structured.inputID))
        expect((yield* SessionInput.find(database.db, inputID))?.promotedSeq).toBeUndefined()
        expect((yield* jobs.list()).filter((item) => item.metadata?.sessionId === childID)).toHaveLength(1)
        if (scenario === "cancel-steers" || scenario === "model-stop-resume" || scenario === "user-stop-resume") {
          if (scenario === "user-stop-resume") yield* jobs.cancel(job.id)
          if (scenario !== "user-stop-resume") {
          routedResponses.set("repl_main_thread", [[
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "cancel-active-task", name: "TaskStop", input: { task_id: job.id } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
          ], fragmentFixture("text", "cancel-task-parent", ["Stopped the task."]).completeEvents])
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Stop this task" }), resume: false })
          yield* session.resume(sessionID)
          }
          expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("cancelled")
          expect((yield* SessionInput.find(database.db, inputID))?.cancelledSeq).toBeDefined()
          expect((yield* SessionInput.find(database.db, inputID))?.promotedSeq).toBeUndefined()
          expect((yield* execution.active).has(childID)).toBe(false)
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
          yield* Deferred.succeed(streamGate!, undefined)
          expect((yield* SessionAgentTask.get(database.db, job.id))?.outcome?.cancellationSource)
            .toBe(scenario === "user-stop-resume" ? "user" : "agent")
          if (scenario !== "cancel-steers") {
            yield* execution.wait(sessionID)
            routedResponses.set("repl_main_thread", [[
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({ id: "stop-resume", name: "SendMessage", input: {
                to: childID, message: "Continue the stopped task", summary: "Continue stopped work",
              } }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
            ], fragmentFixture("text", "stop-resume-parent", ["Processed continuation request."]).completeEvents])
            yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the same agent" }), resume: false })
            yield* session.resume(sessionID)
            const resumed = (yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
              .find((part) => part.type === "tool" && part.id === "stop-resume")
            if (scenario === "user-stop-resume") {
              expect(resumed).toMatchObject({ state: { status: "error" } })
              expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
              expect((yield* jobs.list()).filter((item) => item.metadata?.sessionId === childID)).toHaveLength(1)
              return
            }
            expect(resumed).toMatchObject({ state: { status: "completed", structured: { success: true, agentId: childID } } })
            const next = (yield* jobs.list()).find((item) => item.id !== job.id && item.metadata?.sessionId === childID)!
            expect((yield* jobs.wait({ id: next.id })).info?.status).toBe("completed")
            expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
          }
          return
        }
        yield* Deferred.succeed(streamGate!, undefined)
        expect((yield* jobs.wait({ id: job.id })).info).toMatchObject({ status: "completed", output: "Verified entry point and callers." })
        expect((yield* SessionInput.find(database.db, inputID))?.promotedSeq).toBeDefined()
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        expect(userTexts(requests.findLast((request) => request.querySource === "agent:builtin:general")!).join("\n"))
          .toContain("Verify the callers before finishing.")
        yield* execution.wait(sessionID)
        return
      }
      if (scenario === "ownership") {
        yield* Deferred.await(streamStarted!)
        const active = yield* execution.active
        const observed = {
          childProviderRequests: requests.filter((request) => request.querySource === "agent:builtin:general").length,
          jobStatus: (yield* jobs.get(job.id))?.status,
          childOwnedByCoordinator: active.has(childID),
        }
        // Settle the provider gate before evaluating ownership assertions.
        yield* Deferred.succeed(streamGate!, undefined)
        yield* jobs.wait({ id: job.id })
        expect(observed.childProviderRequests).toBe(1)
        expect(observed.jobStatus).toBe("running")
        expect(observed.childOwnedByCoordinator).toBe(true)
        return
      }
      const settled = (yield* jobs.wait({ id: job.id })).info
      yield* execution.wait(sessionID)
      if (scenario === "sync-success") {
        expect(launch).toMatchObject({ state: { structured: {
          status: "completed", agentId: childID, taskID: job.id,
          output: "The entry point is src/parser.ts.",
        } } })
        expect(settled).toMatchObject({ status: "completed", output: "The entry point is src/parser.ts." })
        expect(yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_task_notification_${job.id}`))).toBeUndefined()
        expect((yield* execution.active).has(childID)).toBe(false)
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        return
      }
      if (scenario === "followup" || scenario === "named-followup" || scenario === "followup-retry") {
        const child = yield* session.get(childID)
        expect(settled?.status).toBe("completed")
        expect(child.parentID).toBe(sessionID)
        streamGate = yield* Deferred.make<void>()
        streamStarted = yield* Deferred.make<void>()
        streamGateQuerySource = "agent:builtin:general"
        routedResponses = new Map([
          ["repl_main_thread", [[
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "acceptance-followup", name: "SendMessage", input: {
              to: scenario === "named-followup" ? "parser-review" : childID, summary: "Check parser callers", message: "Now verify the callers of that entry point.",
            } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
          ], fragmentFixture("text", "followup-parent", ["Requested caller verification."]).completeEvents]],
          ["agent:builtin:general", [fragmentFixture("text", "followup-child", ["Verified parser callers."]).completeEvents]],
        ])
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Ask the same agent to verify callers" }), resume: false })
        yield* session.resume(sessionID)
        const followup = (yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === "acceptance-followup")
        expect(followup).toMatchObject({ state: { status: "completed", structured: { success: true, agentId: childID } } })
        const next = (yield* jobs.list()).find((item) => item.type === "task" && item.id !== job.id && item.metadata?.sessionId === childID)
        expect(next).toBeDefined()
        if (!next) return yield* Effect.die("Follow-up did not create a new logical task")
        yield* Deferred.await(streamStarted)
        routedResponses.set("repl_main_thread", [[
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "stop-previous-task", name: "TaskStop", input: { task_id: job.id } }),
          LLMEvent.toolCall({ id: "read-previous-task", name: "read", input: { path: job.metadata?.outputFile } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ], fragmentFixture("text", "old-result-parent", ["The previous task result is preserved."]).completeEvents])
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Stop and inspect only the previous task" }), resume: false })
        yield* session.resume(sessionID)
        const previousResults = (yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
        expect(previousResults.find((part) => part.type === "tool" && part.id === "stop-previous-task"))
          .toMatchObject({ state: { status: "completed", structured: { task_id: job.id, stopped: false } } })
        expect(previousResults.find((part) => part.type === "tool" && part.id === "read-previous-task"))
          .toMatchObject({ state: { status: "completed", structured: {
            content: expect.stringContaining("The entry point is src/parser.ts."),
          } } })
        expect((yield* execution.active).has(childID)).toBe(true)
        expect((yield* jobs.get(next.id))?.status).toBe("running")
        yield* Deferred.succeed(streamGate, undefined)
        expect((yield* jobs.wait({ id: next.id })).info).toMatchObject({ status: "completed", output: "Verified parser callers." })
        const resumed = requests.filter((request) => request.querySource === "agent:builtin:general").at(-1)
        if (!resumed) return yield* Effect.die("Missing follow-up request")
        const resumedText = userTexts(resumed).join("\n")
        expect(resumedText).not.toContain("<parent_context>")
        expect(resumedText).not.toContain("Delegate the parser review")
        expect(resumedText).toContain("Now verify the callers of that entry point.")
        expect((yield* jobs.get(job.id))?.output).toBe("The entry point is src/parser.ts.")
        yield* execution.wait(sessionID)
        if (scenario === "followup-retry") {
          const applicationTools = yield* Tools.Service.pipe(Effect.provide(locations.get(location)))
          const receipt = (yield* SessionAgentTask.inputs(database.db, next.id))[0]!
          yield* applicationTools.register({ ReplayMessage: Tool.make({
            description: "Replay the recorded SendMessage transport request", input: Schema.Struct({}),
            output: Schema.Struct({ status: Schema.String }),
            execute: (_input, context) => context.sendAgentMessage!({
              targetSessionID: childID, message: receipt.prompt.text,
              sender: { sessionID, assistantMessageID: receipt.source.assistantMessageID,
                toolCallID: receipt.source.toolCallID, agent: context.agent },
            }).pipe(Effect.map((result) => ({ status: result.status })),
              Effect.mapError((error) => new Tool.Failure({ message: String(error) }))),
          }) })
        }
        routedResponses.set("repl_main_thread", [[
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "read-followup-task", name: "read", input: { path: next.metadata?.outputFile } }),
          ...(scenario === "followup-retry" ? [LLMEvent.toolCall({ id: "replay-followup", name: "ReplayMessage", input: {} })] : []),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ], fragmentFixture("text", "new-result-parent", ["Caller verification is complete."]).completeEvents])
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Read the follow-up result" }), resume: false })
        yield* session.resume(sessionID)
        expect((yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === "read-followup-task"))
          .toMatchObject({ state: { status: "completed", structured: {
            content: expect.stringContaining("Verified parser callers."),
          } } })
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        if (scenario === "followup-retry") {
          expect((yield* session.context(sessionID)).flatMap((message) => message.type === "assistant" ? message.content : [])
            .find((part) => part.type === "tool" && part.id === "replay-followup"))
            .toMatchObject({ state: { status: "completed", structured: { status: "delivered" } } })
          expect((yield* jobs.list()).filter((item) => item.metadata?.sessionId === childID)).toHaveLength(2)
        }
        return
      }
      const childMessages = yield* session.context(childID)
      const last = childMessages.findLast((message) => message.type === "assistant")
      const notification = yield* SessionInput.find(
        database.db, SessionMessage.ID.make(`msg_task_notification_${job.id}`),
      )
      const observed = {
        jobStatus: settled?.status,
        output: settled?.output,
        assistantFinish: last?.type === "assistant" ? last.finish : undefined,
        assistantError: last?.type === "assistant" ? last.error : undefined,
        notifiedCompleted: notification?.prompt.text.includes("<status>completed</status>"),
        childProviderRequests: requests.filter((request) => request.querySource === "agent:builtin:general").length,
      }
      expect(observed.childProviderRequests).toBe(1)
      if (providerFailure) expect(observed.assistantError).toMatchObject({ message: "Acceptance provider failure" })
      if (emptyResult) expect(observed.output).toBe("")
      expect(observed.jobStatus).not.toBe("completed")
      if (synchronous) expect(notification).toBeUndefined()
      if (!synchronous) expect(observed.notifiedCompleted).toBe(false)
    }), 20_000)
  }

  for (const reporting of ["completed", "delivery-failed", "cancelled"] as const)
  taskAcceptanceIt.live(`ordinary named agents wait for a resumed sibling's result: ${reporting}`, () => Effect.gen(function* () {
    const previousFork = process.env.STODEX_FORK_SUBAGENT
    const previousTeams = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
    process.env.STODEX_FORK_SUBAGENT = "0"
    process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "0"
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (previousFork === undefined) delete process.env.STODEX_FORK_SUBAGENT
      else process.env.STODEX_FORK_SUBAGENT = previousFork
      if (previousTeams === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
      else process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previousTeams
    }))
    yield* setup
    const session = yield* SessionV2.Service
    const jobs = yield* BackgroundJob.Service
    const database = yield* Database.Service
    const execution = yield* SessionExecution.Service
    const locations = yield* LocationServiceMap.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.resolve("/project")) })
    yield* database.db.update(SessionTable).set({ directory: location.directory })
      .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
    yield* agents.transform((draft) => {
      for (const name of ["general", "peer-reviewer"])
        draft.update(AgentV2.ID.make(name), (agent) => {
          agent.mode = "subagent"
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
    })
    runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
    const verificationStarted = yield* Deferred.make<void>()
    const releaseVerification = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(releaseVerification, undefined))
    const handingBack = yield* Deferred.make<void>()
    routedResponses = new Map([
      ["repl_main_thread", [
        [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "named-review", name: "Task", input: {
          name: "parser-review", description: "Inspect parser", subagent_type: "general", prompt: "Find the parser entry point",
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
        [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "named-caller", name: "Task", input: {
          name: "caller-checker", description: "Check callers", subagent_type: "peer-reviewer", prompt: "Ask parser-review to verify its callers",
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
        fragmentFixture("text", "named-main-report", ["Parser and callers verified."]).completeEvents,
        fragmentFixture("text", "named-main-notified", ["The parser review includes caller verification."]).completeEvents,
      ]],
      ["agent:builtin:general", [
        fragmentFixture("text", "named-parser-result", ["The entry point is src/parser.ts."]).completeEvents,
        fragmentFixture("text", "named-parser-resumed", ["Verified parser callers from the sibling request."]).completeEvents,
      ]],
      ["agent:builtin:peer-reviewer", [
        [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "sibling-message", name: "SendMessage", input: {
          to: "parser-review", message: "Verify parser callers from this sibling request.", summary: "Verify callers",
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
        fragmentFixture("text", "named-sibling-result", ["Requested verification from parser-review."]).completeEvents,
        fragmentFixture("text", "named-sibling-final", ["Parser callers verified; the review is complete."]).completeEvents,
      ]],
    ])
    routedResponseStreams = new Map([
      ["agent:builtin:general", [
        Stream.fromIterable(fragmentFixture("text", "named-parser-result", ["The entry point is src/parser.ts."]).completeEvents),
        Stream.fromEffect(Deferred.succeed(verificationStarted, undefined)).pipe(
          Stream.flatMap(() => Stream.fromEffect(Deferred.await(releaseVerification))),
          Stream.flatMap(() => Stream.fromIterable(fragmentFixture("text", "named-parser-resumed", ["Verified parser callers from the sibling request."]).completeEvents)),
        ),
      ]],
      ["agent:builtin:peer-reviewer", [
        Stream.fromIterable(routedResponses.get("agent:builtin:peer-reviewer")![0]!),
        Stream.fromIterable(routedResponses.get("agent:builtin:peer-reviewer")![1]!).pipe(Stream.ensuring(Deferred.succeed(handingBack, undefined))),
        Stream.fromIterable(routedResponses.get("agent:builtin:peer-reviewer")![2]!),
      ]],
    ])
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Delegate parser review and caller verification", execution: { interactive: true } }), resume: false })
    const parentRun = yield* session.resume(sessionID).pipe(Effect.forkScoped)
    yield* Deferred.await(verificationStarted).pipe(Effect.timeout("5 seconds"))
    yield* Deferred.await(handingBack).pipe(Effect.timeout("5 seconds"))
    const waiting = (yield* jobs.list()).find((job) => job.metadata?.agent === "peer-reviewer")!
    expect(waiting.status).toBe("running")
    expect(requests.filter((request) => request.querySource === "repl_main_thread")).toHaveLength(2)
    if (reporting === "delivery-failed") yield* database.db.run(
      `CREATE TRIGGER fail_sibling_report BEFORE INSERT ON session_input WHEN NEW.session_id = '${waiting.metadata!.sessionId}' AND NEW.agent_task_id IS NULL BEGIN SELECT RAISE(ABORT, 'sibling-report-unavailable'); END`,
    )
    if (reporting === "cancelled") {
      yield* jobs.cancel(waiting.id)
      yield* execution.wait(SessionV2.ID.make(String(waiting.metadata?.sessionId)))
    }
    yield* Deferred.succeed(releaseVerification, undefined)
    yield* Fiber.join(parentRun)
    const all = yield* jobs.list()
    const sibling = all.find((job) => job.metadata?.agent === "peer-reviewer")
    const reviews = all.filter((job) => job.metadata?.agent === "general")
    expect(sibling).toBeDefined()
    if (sibling) {
      const history = yield* session.context(SessionV2.ID.make(String(sibling.metadata?.sessionId)))
      const sent = history.flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "sibling-message")
      expect(sent).toMatchObject({ state: { status: "completed", structured: { success: true } } })
    }
    expect(reviews).toHaveLength(2)
    if (!sibling || reviews.length !== 2) return yield* Effect.die("Sibling message did not resume the original agent")
    const childID = SessionV2.ID.make(String(reviews[0]!.metadata?.sessionId))
    expect(reviews[1]!.metadata?.sessionId).toBe(childID)
    const source = yield* SessionAgentTask.get(database.db, reviews[1]!.id)
    expect(source?.source.parentSessionID).toBe(sessionID)
    expect(source?.source.senderSessionID).toBe(SessionV2.ID.make(String(sibling.metadata?.sessionId)))
    expect(source?.reportTo).toEqual({ sessionID: SessionV2.ID.make(String(sibling.metadata?.sessionId)), taskID: sibling.id })
    expect((yield* jobs.wait({ id: reviews[1]!.id })).info?.status).toBe("completed")
    if (reporting === "delivery-failed") {
      expect(sibling.status).toBe("error")
      expect((yield* SessionAgentTask.get(database.db, sibling.id))?.outcome?.reason).toContain("sibling-report-unavailable")
      expect((yield* SessionAgentTask.get(database.db, reviews[1]!.id))?.deliveryError).toContain("sibling-report-unavailable")
      yield* database.db.run("DROP TRIGGER fail_sibling_report")
      yield* execution.wait(sessionID)
      expect(requests.filter((request) => request.querySource === "agent:builtin:peer-reviewer")).toHaveLength(2)
      return
    }
    const notified = yield* waitForTaskNotification(reviews[1]!.id)
    expect(notified.sessionID).toBe(SessionV2.ID.make(String(sibling.metadata?.sessionId)))
    expect(notified.prompt.text).toContain("Verified parser callers from the sibling request.")
    yield* execution.wait(sessionID)
    if (reporting === "cancelled") {
      yield* execution.wait(SessionV2.ID.make(String(sibling.metadata?.sessionId)))
      expect(sibling.status).toBe("cancelled")
      expect((yield* SessionAgentTask.get(database.db, sibling.id))?.outcome?.cancellationSource).toBe("user")
      expect(requests.filter((request) => request.querySource === "agent:builtin:peer-reviewer")).toHaveLength(2)
      return
    }
    expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
    expect(userTexts(requests.findLast((request) => request.querySource === "agent:builtin:general")!).join("\n"))
      .toContain("Verify parser callers from this sibling request.")
    const checker = requests.find((request) => request.querySource === "agent:builtin:peer-reviewer")!
    expect(userTexts(checker).join("\n")).toContain("parser-review")
    expect(checker.system.map((part) => part.text).join("\n")).toContain("- main:")
    expect(checker.system.map((part) => part.text).join("\n")).toContain("- parser-review:")
    expect(sibling.output).toBe("Parser callers verified; the review is complete.")
    expect(userTexts(requests.findLast((request) => request.querySource === "agent:builtin:peer-reviewer")!).join("\n"))
      .toContain("Verified parser callers from the sibling request.")
  }), 20_000)

  for (const testCase of [
    { label: "ordinary main session", querySource: "repl_main_thread", expected: 1 },
    { label: "child opened as main session", querySource: "repl_main_thread", child: true, expected: 0 },
    { label: "agent turn", querySource: "agent:builtin:general", expected: 0 },
    { label: "summary turn", querySource: "agent_summary", expected: 0 },
    { label: "Static Workflow", querySource: "repl_main_thread", metadata: { staticWorkflow: {} }, expected: 0 },
    { label: "Dynamic Workflow", querySource: "repl_main_thread", metadata: { dynamicWorkflow: {} }, expected: 0 },
  ] as const) {
    it.effect(`background reporting guidance scope: ${testCase.label}`, () => Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const database = yield* Database.Service
      const parentID = SessionV2.ID.make("ses_reporting_parent")
      if ("child" in testCase) yield* insertSession(parentID)
      yield* database.db.update(SessionTable).set({
        parent_id: "child" in testCase ? parentID : null,
        metadata: "metadata" in testCase ? testCase.metadata : {},
      }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      response = fragmentFixture("text", "reporting-scope-answer", ["Ready"]).completeEvents
      for (const text of ["Inspect the project", "Also build the website"]) {
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text }), resume: false })
        yield* runner.query({ sessionID, force: true, querySource: testCase.querySource, maxTurns: 1 })
        expect(requests.at(-1)!.system.filter(part => part.text === TaskNotification.reportingGuidance))
          .toHaveLength(testCase.expected)
      }
      expect(JSON.stringify(yield* session.context(sessionID))).not.toContain(TaskNotification.reportingGuidance)
    }))
  }

  const waitForTaskNotification = (taskID: string) => Effect.gen(function* () {
    const database = yield* Database.Service
    for (let attempts = 0; attempts < 10_000; attempts++) {
      const input = yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_task_notification_${taskID}`))
      if (input) return input
      yield* Effect.yieldNow
    }
    return yield* Effect.die("Task completed without delivering its notification")
  })

  taskAcceptanceIt.effect("durably delivers a completed Claude background Agent result to the next parent turn", () =>
    Effect.gen(function* () {
      yield* setupTaskNotification
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const execution = yield* SessionExecution.Service
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()
      streamGateQuerySource = "agent:builtin:general"
      runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Inspect the parser in the background" }),
        resume: false,
      })
      routedResponses = new Map([
        [
          "repl_main_thread",
          [
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({
                id: "call-background-agent",
                name: "Task",
                input: {
                  prompt: "Find the parser entry point",
                  description: "Inspect parser",
                  subagent_type: "general",
                  run_in_background: true,
                },
              }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            fragmentFixture("text", "text-background-launched", ["I launched the parser inspection."]).completeEvents,
            fragmentFixture("text", "text-background-delivered", ["The parser is in src/parser.ts."]).completeEvents,
          ],
        ],
        [
          "agent:builtin:general",
          [
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.textStart({ id: "text-background-child-progress" }),
              LLMEvent.textDelta({ id: "text-background-child-progress", text: "Checking parser candidates" }),
              LLMEvent.textEnd({ id: "text-background-child-progress" }),
              LLMEvent.toolCall({ id: "call-background-child-search", name: "ToolSearch", input: { query: "parser" } }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            fragmentFixture("text", "text-background-child", ["Found the parser in src/parser.ts"]).completeEvents,
          ],
        ],
      ])

      const parentRun = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* waitForRequestCount(3)
      expect(requests.map((request) => request.querySource)).toContain("agent:builtin:general")
      const job = yield* waitForTaskJob(jobs, sessionID)
      expect(job.status).toBe("running")

      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(parentRun)
      expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("completed")

      const admitted = yield* waitForTaskNotification(job.id)
      expect(admitted?.prompt.text).toContain("<status>completed</status>")
      yield* execution.wait(sessionID)
      expect(requests).toHaveLength(5)
      const notifications = (yield* session.context(sessionID)).filter(
        (message) => message.type === "user" && message.text.trimStart().startsWith("<task-notification>"),
      )
      expect(notifications).toHaveLength(1)
      const notification = notifications[0]
      if (!notification || notification.type !== "user") return yield* Effect.die("Task notification was not projected")
      expect(notification.text).toContain("<status>completed</status>")
      expect(notification.text).toContain("<tool-use-id>call-background-agent</tool-use-id>")
      expect(notification.text).toContain("<result>Found the parser in src/parser.ts</result>")
      expect(notification.text).not.toContain("Checking parser candidates")
      expect(notification.text).toContain("<usage><total_tokens>")
      expect(requests.some((request) => request.querySource === "repl_main_thread" &&
        userTexts(request).includes(`A background agent completed a task:\n${notification.text}`))).toBe(true)
      for (const request of requests) {
        const guidance = request.system.map(part => part.text).join("\n")
        if (request.querySource === "repl_main_thread") expect(guidance).toContain(TaskNotification.reportingGuidance)
        if (request.querySource?.startsWith("agent:")) expect(guidance).not.toContain(TaskNotification.reportingGuidance)
      }

      const beforeReplay = notification
      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "user" && message.text.trimStart().startsWith("<task-notification>"),
        ),
      ).toEqual([beforeReplay])

      routedResponses = new Map([
        ["repl_main_thread", [fragmentFixture("text", "text-new-task", ["Starting the website task."]).completeEvents]],
      ])
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Also build the website" }),
        resume: false,
      })
      yield* session.resume(sessionID)
      const nextRequest = requests.at(-1)!
      expect(nextRequest.querySource).toBe("repl_main_thread")
      expect(userTexts(nextRequest)).toContain("Also build the website")
      expect(userTexts(nextRequest)).toContain(`A background agent completed a task:\n${notification.text}`)
      expect(nextRequest.system.map(part => part.text).join("\n")).toContain(TaskNotification.reportingGuidance)
    }),
  )

  taskAcceptanceIt.effect("durably delivers a failed Claude background Agent notification without result or usage", () =>
    Effect.gen(function* () {
      yield* setupTaskNotification
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const execution = yield* SessionExecution.Service
      runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Inspect the failing parser in the background" }),
        resume: false,
      })
      routedResponses = new Map([
        [
          "repl_main_thread",
          [
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({
                id: "call-background-agent-failed",
                name: "Task",
                input: {
                  prompt: "Find the parser entry point",
                  description: "Inspect parser",
                  subagent_type: "general",
                  run_in_background: true,
                },
              }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            fragmentFixture("text", "text-background-failed-launched", ["I launched the parser inspection."])
              .completeEvents,
            fragmentFixture("text", "text-background-failed-delivered", ["The parser inspection failed."])
              .completeEvents,
          ],
        ],
      ])
      routedResponseStreams = new Map([["agent:builtin:general", [Stream.fail(providerUnavailable())]]])

      yield* session.resume(sessionID)
      const job = yield* waitForTaskJob(jobs, sessionID)
      expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("error")

      const admitted = yield* waitForTaskNotification(job.id)
      expect(admitted?.prompt.text).toContain("<status>failed</status>")
      expect(admitted?.prompt.text).toContain('<summary>Agent "Inspect parser" failed:')
      expect(admitted?.prompt.text).toContain("test.stream: Provider unavailable</summary>")
      expect(admitted?.prompt.text).toContain("<tool-use-id>call-background-agent-failed</tool-use-id>")
      expect(admitted?.prompt.text).not.toContain("<result>")
      expect(admitted?.prompt.text).not.toContain("<usage>")

      yield* execution.wait(sessionID)
      const notifications = (yield* session.context(sessionID)).filter(
        (message) => message.type === "user" && message.text.trimStart().startsWith("<task-notification>"),
      )
      expect(notifications).toHaveLength(1)
    }),
  )

  taskAcceptanceIt.effect("durably delivers one killed Claude background Agent notification after cancellation", () =>
    Effect.gen(function* () {
      yield* setupTaskNotification
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const execution = yield* SessionExecution.Service
      const childGate = yield* Deferred.make<void>()
      const childTextEmitted = yield* Deferred.make<void>()
      runPermissionRequestHook = () => Effect.succeed({ executions: [], decision: { behavior: "allow" as const } })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Inspect the parser until cancelled" }),
        resume: false,
      })
      routedResponses = new Map([
        [
          "repl_main_thread",
          [
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({
                id: "call-background-agent-killed",
                name: "Task",
                input: {
                  prompt: "Keep inspecting the parser",
                  description: "Inspect parser",
                  subagent_type: "general",
                  run_in_background: true,
                },
              }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            fragmentFixture("text", "text-background-killed-launched", ["I launched the parser inspection."])
              .completeEvents,
            fragmentFixture("text", "text-background-killed-delivered", ["The parser inspection was stopped."])
              .completeEvents,
          ],
        ],
      ])
      routedResponseStreams = new Map([
        [
          "agent:builtin:general",
          [
            Stream.concat(
              Stream.fromIterable([
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.textStart({ id: "text-background-killed-child" }),
                LLMEvent.textDelta({ id: "text-background-killed-child", text: "Found a partial parser lead" }),
                LLMEvent.textEnd({ id: "text-background-killed-child" }),
              ]),
              Stream.fromEffect(Deferred.succeed(childTextEmitted, undefined)).pipe(
                Stream.flatMap(() => Stream.fromEffect(Deferred.await(childGate))),
                Stream.flatMap(() =>
                  Stream.fromIterable([
                    LLMEvent.stepFinish({ index: 0, reason: "stop" }),
                    LLMEvent.finish({ reason: "stop" }),
                  ]),
                ),
              ),
            ),
          ],
        ],
      ])

      yield* session.resume(sessionID)
      yield* Deferred.await(childTextEmitted)
      const job = yield* waitForTaskJob(jobs, sessionID)
      expect(job.status).toBe("running")
      const monitor = yield* jobs.start({ type: "monitor", metadata: { sessionID: job.metadata?.sessionId }, run: Effect.never })
      const independentMonitor = yield* jobs.start({ type: "monitor", metadata: { sessionID }, run: Effect.never })
      expect((yield* jobs.cancel(job.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(monitor.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(independentMonitor.id))?.status).toBe("running")
      expect((yield* jobs.cancel(job.id))?.status).toBe("cancelled")

      const admitted = yield* waitForTaskNotification(job.id)
      expect(admitted?.prompt.text).toContain("<status>killed</status>")
      expect(admitted?.prompt.text).toContain('<summary>Agent "Inspect parser" cancelled: stopped</summary>')
      expect(admitted?.prompt.text).toContain("<tool-use-id>call-background-agent-killed</tool-use-id>")
      expect(admitted?.prompt.text).toContain("<result>Found a partial parser lead</result>")
      expect(admitted?.prompt.text).not.toContain("<usage>")

      yield* execution.wait(sessionID)
      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "user" && message.text.trimStart().startsWith("<task-notification>"),
      )
      expect(beforeReplay).toHaveLength(1)
      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "user" && message.text.trimStart().startsWith("<task-notification>"),
        ),
      ).toEqual(beforeReplay)
    }),
  )

  for (const cached of [false, true]) {
    it.effect(`restores read and skill tool context after compaction and durable replay (cached=${cached})`, () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        const registry = yield* ToolRegistry.Service
        const skill = SkillV2.Info.make({
          name: "effect",
          description: "Effect guidance",
          location: AbsolutePath.make("/skills/effect/SKILL.md"),
          content: "skill source content",
        })
        availableSkills.push(skill)
        if (cached) yield* seedCompactionHistory
        const memory = cached ? yield* sessionMemoryFixture("## Objective\n- Preserve restored context") : undefined

        let readExecutions = 0
        const readInputs: unknown[] = []
        yield* registry.register({
          read: Tool.make({
            description: "Read a file",
            input: Schema.Struct({ path: Schema.String, offset: Schema.optional(Schema.Number), limit: Schema.optional(Schema.Number) }),
            output: Schema.String,
            execute: (input) =>
              Effect.sync(() => {
                readExecutions++
                readInputs.push(input)
                return `${readExecutions === 1 ? "original" : "restored"} content from ${input.path}`
              }),
            toModelOutput: ({ output }) => [
              { type: "text", text: output },
              { type: "file", mime: "image/png", data: "aGVsbG8=", name: "preview.png" },
            ],
          }),
          skill: Tool.make({
            description: "Load a skill",
            input: Schema.Struct({ name: Schema.String }),
            output: Schema.String,
            execute: ({ name }) => Effect.succeed(`model output for ${name} skill`),
          }),
        })

        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Inspect src/main.ts using effect" }),
          resume: false,
        })
        responses = [
          [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "call-compact-read", name: "read", input: { path: "src/main.ts", offset: 100, limit: 40 } }),
            LLMEvent.toolCall({ id: "call-compact-skill", name: "skill", input: { name: "effect" } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
            LLMEvent.finish({ reason: "tool-calls" }),
          ],
          fragmentFixture("text", "text-before-attachment-compact", ["Inspected"]).completeEvents,
        ]
        yield* session.resume(sessionID)
        expect(readExecutions).toBe(1)

        const original = requests.at(-1)!
        if (memory) yield* memory.summarize(sessionID)
        requests.length = 0
        responses = undefined
        response = fragmentFixture("text", "text-attachment-summary", [
          "## Objective\n- Preserve restored context",
        ]).completeEvents
        yield* session.compact({ sessionID })
        expect(readExecutions).toBe(2)
        expect(readInputs).toEqual(Array.from({ length: 2 }, () => ({ path: "src/main.ts", offset: 100, limit: 40 })))
        expect(requests).toHaveLength(cached ? 0 : 1)

        const compacted = yield* session.context(sessionID)
        const boundary = compacted[0]
        if (boundary?.type !== "compaction") throw new Error("Missing model compact boundary")
        expect(boundary.tokenEstimate!.after).toBe(
          estimateRequestTokens({
            system: original.system,
            messages: toLLMMessages(compacted, model),
            tools: original.tools,
          }),
        )
        expect(
          toLLMMessages(compacted, model)
            .flatMap((message) => message.content)
            .filter((part) => part.type === "media"),
        ).toHaveLength(1)
        const beforeReplay = compacted.filter((message) => message.type === "synthetic")
        expect(beforeReplay).toMatchObject([
          { metadata: { compactionAttachmentPart: "file" } },
          { metadata: { compactionAttachment: { type: "file", filename: "src/main.ts" } } },
          {
            metadata: {
              compactionAttachment: {
                type: "invoked_skills",
                skills: [
                  {
                    name: "effect",
                    path: skill.location,
                    content: "model output for effect skill",
                  },
                ],
              },
            },
          },
        ])

        yield* replaySessionProjection(sessionID)
        expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
          beforeReplay,
        )

        requests.length = 0
        response = fragmentFixture("text", "text-after-attachment-compact", ["Continued"]).completeEvents
        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Continue with restored context" }),
          resume: false,
        })
        yield* session.resume(sessionID)

        const texts = userTexts(requests[0]!)
        expect(texts.join("\n")).toContain("## Objective\n- Preserve restored context")
        expect(texts.join("\n")).toContain('Called the read tool with the following input: {"path":"src/main.ts","offset":100,"limit":40}')
        expect(texts.join("\n")).toContain("restored content from src/main.ts")
        expect(texts.join("\n")).not.toContain("original content from src/main.ts")
        expect(texts.join("\n")).toContain("The following skills were invoked in this session")
        expect(texts.join("\n")).toContain("model output for effect skill")
        expect(texts.at(-1)).toBe("Continue with restored context")
      }),
    )
  }

  it.effect("durably clears nested-memory read triggers and preserves them through event replay", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        read: Tool.make({
          description: "Read a file",
          input: Schema.Struct({ path: Schema.String }),
          output: Schema.String,
          execute: ({ path }) => Effect.succeed(`content from ${path}`),
        }),
      })

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Read src/no-instructions.ts" }), resume: false })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-nested-empty", name: "read", input: { path: "src/no-instructions.ts" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "text-after-nested-empty", ["Done"]).completeEvents,
      ]
      yield* session.resume(sessionID)

      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.nestedMemory !== undefined,
      )
      expect(beforeReplay).toMatchObject([
        {
          text: "",
          metadata: {
            modelVisible: false,
            nestedMemory: { processedTriggerIDs: ["call-nested-empty"] },
          },
        },
      ])

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.nestedMemory !== undefined,
        ),
      ).toEqual(beforeReplay)

      requests.length = 0
      response = fragmentFixture("text", "text-after-nested-replay", ["Still done"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.nestedMemory !== undefined,
        ),
      ).toHaveLength(1)
    }),
  )

  it.effect("runs Claude SessionStart startup once before the first provider turn", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ agent: "build", model: { providerID: "fake", id: "fake-model" } })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const session = yield* SessionV2.Service
      const inputs: Hook.SessionStartInput[] = []
      runSessionStartHook = (input) =>
        Effect.sync(() => {
          inputs.push(input)
          return {
            executions: [
              {
                command: "session-startup",
                outcome: "success" as const,
                stdout: "plain startup context",
                stderr: "",
                exitCode: 0,
                durationMs: 1,
                modelVisibleOutput: "plain startup context",
                additionalContext: "structured startup context",
                watchPaths: ["/project/.env"],
              },
            ],
            additionalContexts: ["structured startup context"],
            initialUserMessage: "hook-provided first turn",
            watchPaths: ["/project/.env"],
          }
        })

      response = fragmentFixture("text", "text-session-startup", ["Started"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First request" }), resume: false })
      yield* session.resume(sessionID)

      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({
        source: "startup",
        agentType: "build",
        model: "fake/fake-model",
        transcriptPath: "/transcripts/ses_runner_test.jsonl",
      })
      expect(setupHookInputs).toEqual([])
      expect(watcherInputs).toContainEqual({ sessionID, cwd: "/project", watchPaths: ["/project/.env"] })
      expect(userTexts(requests[0]!).join("\n")).toContain("SessionStart:startup hook success: plain startup context")
      expect(userTexts(requests[0]!).join("\n")).toContain("structured startup context")
      expect(userTexts(requests[0]!).join("\n")).toContain("hook-provided first turn")
      expect(userTexts(requests[0]!).join("\n")).toContain("First request")
      expect(
        (yield* session.context(sessionID)).filter(
          (message) =>
            message.type === "synthetic" &&
            typeof message.metadata?.hook === "object" &&
            message.metadata.hook !== null &&
            "event" in message.metadata.hook &&
            message.metadata.hook.event === "SessionStart",
        ),
      ).toMatchObject([
        { metadata: { modelVisible: false, hook: { command: "session-startup", watchPaths: ["/project/.env"] } } },
        { metadata: { modelVisible: true, hook: { source: "startup" } } },
        { metadata: { modelVisible: true, hook: { additionalContext: true } } },
        { text: "hook-provided first turn", metadata: { modelVisible: true, hook: { initialUserMessage: true } } },
      ])

      requests.length = 0
      response = fragmentFixture("text", "text-after-session-startup", ["Continued"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second request" }), resume: false })
      yield* session.resume(sessionID)
      expect(inputs).toHaveLength(1)
    }),
  )

  it.effect("uses Claude SessionStart resume when a runner adopts existing history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const inputs: Hook.SessionStartInput[] = []
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: "existing durable history",
        metadata: { modelVisible: true },
      })
      runSessionStartHook = (input) =>
        Effect.sync(() => {
          inputs.push(input)
          return { executions: [], additionalContexts: [], watchPaths: [] }
        })
      response = fragmentFixture("text", "text-session-resume", ["Resumed"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue existing session" }), resume: false })
      yield* session.resume(sessionID)
      expect(inputs.map((input) => input.source)).toEqual(["resume"])
      expect(setupHookInputs).toEqual([])
    }),
  )

  it.effect("runs Claude compact hooks in order and durably replays SessionStart context", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const order: string[] = []
      const preInputs: Hook.PreCompactInput[] = []
      const startInputs: Hook.SessionStartInput[] = []
      const postInputs: Hook.PostCompactInput[] = []
      runPreCompactHook = (input) =>
        Effect.sync(() => {
          order.push("PreCompact")
          preInputs.push(input)
          return {
            executions: [
              {
                command: "pre-compact",
                outcome: "success" as const,
                stdout: "hook instructions",
                stderr: "",
                exitCode: 0,
                durationMs: 1,
                outsideOutput: "hook instructions",
              },
            ],
            newCustomInstructions: "hook instructions",
          }
        })
      runSessionStartHook = (input) =>
        Effect.sync(() => {
          if (input.source !== "compact") return { executions: [], additionalContexts: [], watchPaths: [] }
          order.push("SessionStart")
          startInputs.push(input)
          return {
            executions: [
              {
                command: "session-start",
                outcome: "success" as const,
                stdout: "plain hook context",
                stderr: "",
                exitCode: 0,
                durationMs: 1,
                modelVisibleOutput: "plain hook context",
                additionalContext: "structured hook context",
              },
            ],
            additionalContexts: ["structured hook context"],
            watchPaths: [],
          }
        })
      runPostCompactHook = (input) =>
        Effect.sync(() => {
          order.push("PostCompact")
          postInputs.push(input)
          return {
            executions: [
              {
                command: "post-compact",
                outcome: "non_blocking_error" as const,
                stdout: "",
                stderr: "post hook failed",
                exitCode: 1,
                durationMs: 1,
              },
            ],
          }
        })

      response = fragmentFixture("text", "text-before-hook-compact", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Earlier request" }), resume: false })
      yield* session.resume(sessionID)

      requests.length = 0
      response = fragmentFixture("text", "text-hook-compact-summary", ["durable compact summary"]).completeEvents
      yield* session.compact({ sessionID, prompt: Prompt.make({ text: "user instructions" }) })

      expect(order).toEqual(["PreCompact", "SessionStart", "PostCompact"])
      expect(preInputs).toMatchObject([
        {
          trigger: "manual",
          customInstructions: "user instructions",
          transcriptPath: "/transcripts/ses_runner_test.jsonl",
        },
      ])
      expect(startInputs).toMatchObject([
        {
          source: "compact",
          agentType: "build",
          model: "fake/fake-model",
          transcriptPath: "/transcripts/ses_runner_test.jsonl",
        },
      ])
      expect(postInputs).toMatchObject([
        {
          trigger: "manual",
          compactSummary: "durable compact summary",
          transcriptPath: "/transcripts/ses_runner_test.jsonl",
        },
      ])
      expect(userTexts(requests[0]!).at(-1)).toContain("Additional focus: user instructions\n\nhook instructions")
      const beforeReplay = (yield* session.context(sessionID)).filter((message) => message.type === "synthetic")
      expect(beforeReplay).toMatchObject([
        { metadata: { modelVisible: false, hook: { event: "SessionStart", command: "session-start" } } },
        { text: expect.stringContaining("SessionStart:compact hook success: plain hook context") },
        { text: expect.stringContaining("SessionStart hook additional context: structured hook context") },
        { metadata: { modelVisible: false, hook: { event: "PostCompact", command: "post-compact" } } },
      ])

      yield* replaySessionProjection(sessionID)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toEqual(
        beforeReplay,
      )
      requests.length = 0
      response = fragmentFixture("text", "text-after-hook-compact", ["Continued"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)
      expect(userTexts(requests[0]!).join("\n")).toContain("SessionStart:compact hook success: plain hook context")
      expect(userTexts(requests[0]!).join("\n")).toContain(
        "SessionStart hook additional context: structured hook context",
      )
      expect(userTexts(requests[0]!).join("\n")).not.toContain("post hook failed")
    }),
  )

  it.effect("switching models applies the configured automatic compaction threshold before the next provider turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      currentModel = Model.make({ ...model, route: OpenAIChat.route.with({ limits: { context: 200_000, autoCompactTokens: 160_000 } }) })
      response = fragmentFixture("text", "before-switch", ["Earlier answer"]).completeEvents
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Earlier question ".repeat(180) }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.some(request => request.querySource === "compact")).toBe(false)

      currentModel = Model.make({ ...compactModel, route: OpenAIChat.route.with({ limits: { context: 200_000, autoCompactTokens: 1_500 } }) })
      requests.length = 0
      responses = [
        fragmentFixture("text", "configured-summary", ["## Objective\n- Preserve the task"]).completeEvents,
        fragmentFixture("text", "configured-final", ["Continued"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recent exact request ".repeat(180) }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.map(request => request.querySource)).toEqual(["compact", "repl_main_thread"])
      expect(requests[1]?.model.route.defaults.limits?.autoCompactTokens).toBe(1_500)
      expect(Token.estimate(JSON.stringify({ system: requests[1]!.system, messages: requests[1]!.messages, tools: requests[1]!.tools }))).toBeLessThan(1_500)
      const store = yield* SessionStore.Service
      expect((yield* store.context(sessionID))[0]?.type).toBe("compaction")
    }),
    15_000,
  )

  it.effect("automatically compacts the full conversation into a completed OMP summary", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "text-first", ["Earlier answer"]).completeEvents
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Earlier question ".repeat(180) }),
        resume: false,
      })
      yield* session.resume(sessionID)

      // Leave room for fixed system/tool instructions after history is summarized.
      currentModel = Model.make({ ...compactModel, route: OpenAIChat.route.with({ limits: { context: 4_000, output: 50, autoCompactTokens: 1_500 } }) })
      requests.length = 0
      responses = [
        fragmentFixture("text", "text-summary", ["## Objective\n- Preserve the task"]).completeEvents,
        fragmentFixture("text", "text-final", ["Continued"]).completeEvents,
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Recent exact request ".repeat(180) }),
        resume: false,
      })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]).at(-1)).toContain("## Goal")
      expect(requests[0]?.querySource).toBe("compact")
      expect(requests[1]?.querySource).toBe("repl_main_thread")
      expect(userTexts(requests[1])).toHaveLength(1)
      expect(userTexts(requests[1])[0]).toContain("## Objective\n- Preserve the task")
      expect(userTexts(requests[1])[0]).toContain("Continue the conversation from where it left off")
      expect(userTexts(requests[1])[0]).not.toContain("Recent exact request")

      const context = yield* (yield* SessionStore.Service).context(sessionID)
      expect(context.map((message) => message.type)).toEqual(["compaction", "assistant"])
      expect(context[0]).toMatchObject({
        type: "compaction",
        summary: "## Objective\n- Preserve the task",
      })

      requests.length = 0
      executions.length = 0
      responses = [
        fragmentFixture("text", "text-summary-2", ["## Objective\n- Preserve the updated task"]).completeEvents,
        fragmentFixture("text", "text-final-2", ["Continued again"]).completeEvents,
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Newest exact request ".repeat(180) }),
        resume: false,
      })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0])[0]).toContain("## Objective\n- Preserve the task")
      expect(userTexts(requests[0]).at(-1)).toContain("## Goal")
      expect((yield* (yield* SessionStore.Service).context(sessionID))[0]).toMatchObject({
        type: "compaction",
        summary: "## Objective\n- Preserve the updated task",
      })
    }),
  )

  for (const mode of ["auto", "overflow"] as const)
    it.effect(`preserves redo history while internal notifications ${mode} compact the staged view`, () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        const first = SessionMessage.ID.create()
        const hidden = SessionMessage.ID.create()
        for (const [messageID, text] of [[first, "Visible investigation ".repeat(180)], [hidden, "RESTORE_HIDDEN_REDO_TAIL"]] as const)
          yield* events.publish(SessionEvent.Prompted, { sessionID, messageID, timestamp: yield* DateTime.now, prompt: Prompt.make({ text }), delivery: "steer" })
        yield* events.publish(SessionEvent.RevertEvent.Staged, {
          sessionID, timestamp: yield* DateTime.now,
          revert: { messageID: hidden, boundary: "before", revision: "notification-scope", messageIDs: [hidden], restoreFiles: false },
        })
        currentModel = mode === "auto"
          ? Model.make({ ...compactModel, route: OpenAIChat.route.with({ limits: { context: 4_000, output: 50, autoCompactTokens: 1_500 } }) })
          : recoveryModel
        const notifications: SessionMessage.ID[] = []
        for (const round of [1, 2]) {
          requests.length = 0
          responses = [
            ...(mode === "overflow" ? [[LLMEvent.stepStart({ index: 0 }), LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" })]] : []),
            fragmentFixture("text", `staged-summary-${round}`, [`## Objective\n- Visible notification ${round}`]).completeEvents,
            fragmentFixture("text", `staged-final-${round}`, [`Notification ${round} handled`]).completeEvents,
          ]
          const id = SessionMessage.ID.make(`msg_task_notification_revert_${round}`)
          notifications.push(id)
          yield* SessionInput.admit(database.db, events, { id, sessionID,
            prompt: Prompt.make({ text: `<task-notification>${"Background progress ".repeat(180)}</task-notification>` }),
            delivery: "steer", metadata: { taskNotification: true, origin: { kind: "task-notification" } },
          })
          yield* session.resume(sessionID)
          expect(requests.filter((request) => request.querySource === "compact")).toHaveLength(1)
          expect(JSON.stringify(requests)).not.toContain("RESTORE_HIDDEN_REDO_TAIL")
          expect((yield* session.get(sessionID)).revert?.revision).toBe("notification-scope")
          expect((yield* session.context(sessionID)).find((message) => message.type === "compaction")?.metadata).toMatchObject({ revertContext: { sessionID, scope: "notification-scope" } })
        }
        yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID, timestamp: yield* DateTime.now })
        const restored = yield* session.context(sessionID)
        expect(restored.some((message) => message.id === hidden)).toBe(true)
        expect(restored.filter((message) => message.type === "compaction")).toHaveLength(0)
        for (const id of notifications) expect(restored.some((message) => message.id === id)).toBe(true)
        yield* replaySessionProjection(sessionID)
        expect(yield* session.context(sessionID)).toEqual(restored)
        currentModel = model
        requests.length = 0
        responses = [fragmentFixture("text", "after-redo-notification", ["Restored history used"]).completeEvents]
        yield* SessionInput.admit(database.db, events, { id: SessionMessage.ID.create(), sessionID,
          prompt: Prompt.make({ text: "<task-notification>Report using restored history</task-notification>" }), delivery: "steer",
          metadata: { taskNotification: true, origin: { kind: "task-notification" } },
        })
        yield* session.resume(sessionID)
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain("RESTORE_HIDDEN_REDO_TAIL")
        expect(requests.at(-1)?.system.filter((part) => part.text === "Initial context")).toHaveLength(1)
      }), 30_000)

  it.effect("a 65% measured input and a small tool result continue without compacting encrypted history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      currentModel = Model.make({
        provider: "fake", id: "astra",
        route: OpenAIChat.route.with({ limits: { context: 272_000, autoCompactTokens: 231_200 } }),
      })
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.reasoningStart({ id: "reasoning" }),
          LLMEvent.reasoningEnd({ id: "reasoning", providerMetadata: { openai: { reasoningEncryptedContent: "A".repeat(303_308) } } }),
          LLMEvent.toolCall({ id: "small-call", name: "echo", input: { text: "done" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls", usage: {
            inputTokens: 175_785, nonCachedInputTokens: 297, cacheReadInputTokens: 175_488,
            outputTokens: 115, reasoningTokens: 25,
          } }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        fragmentFixture("text", "follow-up", ["Continue verified work"]).completeEvents,
        fragmentFixture("text", "unexpected-extra-turn", ["Done"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "prior history ".repeat(46_000) }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.map(request => request.querySource)).toEqual(["repl_main_thread", "repl_main_thread"])
      expect(countedRequests).toHaveLength(0)
      expect(JSON.stringify(requests[1]!.messages)).toContain("A".repeat(303_308))
      const latest = (yield* session.context(sessionID)).find(message => message.type === "assistant")
      expect(latest).toMatchObject({ inputBasis: { prefixLength: expect.any(Number), prefixHash: expect.stringMatching(/^[a-f0-9]{64}$/) } })
    }), 30_000)

  for (const [previousInput, counted, shouldCompact] of [
    [160_100, 159_999, false], [160_100, 160_000, false], [159_900, 160_001, true], [160_100, undefined, true],
  ] as const) {
    it.effect(`near the threshold, native count ${counted} with previous input ${previousInput} yields compact=${shouldCompact}`, () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        currentModel = Model.make({
          provider: "fake", id: "calibrated",
          route: OpenAIChat.route.with({ limits: { context: 200_000, autoCompactTokens: 160_000 } }),
        })
        response = [
          LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id: "first" }), LLMEvent.textDelta({ id: "first", text: "First reply" }),
          LLMEvent.textEnd({ id: "first" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop", usage: { inputTokens: previousInput, nonCachedInputTokens: previousInput, outputTokens: 3 } }),
          LLMEvent.finish({ reason: "stop" }),
        ]
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Original task" }), resume: false })
        yield* session.resume(sessionID)
        expect(countedRequests).toHaveLength(0)
        yield* replaySessionProjection(sessionID)
        requests.length = 0
        nativeInputCount = counted
        const answer = fragmentFixture("text", "answer", ["Done"]).completeEvents
        responses = shouldCompact ? [fragmentFixture("text", "summary", ["## Goal\n- Preserve original task"]).completeEvents, answer] : [answer]
        yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
        yield* session.resume(sessionID)
        expect(countedRequests).toHaveLength(1)
        expect(requests.map(request => request.querySource)).toEqual(shouldCompact ? ["compact", "repl_main_thread"] : ["repl_main_thread"])
        if (!shouldCompact) return
        yield* replaySessionProjection(sessionID)
        expect((yield* session.context(sessionID))[0]).toMatchObject({
          type: "compaction", tokenEstimate: { decision: {
            trigger: "threshold", threshold: 160_000, previousInput,
            projectedInput: counted ?? expect.any(Number), source: counted === undefined ? "usage-delta" : "provider-count",
          } },
        })
      }), 30_000)
  }

  it.effect("uses provider usage as the OMP compaction floor and resets it at the summary boundary", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      currentModel = Model.make({
        provider: "fake",
        id: "usage-floor",
        route: OpenAIChat.route.with({ limits: { context: 24000, output: 4000 } }),
      })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "usage-floor-text" }),
        LLMEvent.textDelta({ id: "usage-floor-text", text: "Small visible text" }),
        LLMEvent.textEnd({ id: "usage-floor-text" }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "stop",
          usage: {
            inputTokens: 23000,
            nonCachedInputTokens: 1000,
            cacheReadInputTokens: 22000,
            outputTokens: 10,
            reasoningTokens: 0,
          },
        }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Earlier request" }), resume: false })
      yield* session.resume(sessionID)
      requests.length = 0
      responses = [
        fragmentFixture("text", "usage-floor-summary", ["## Goal\n- Preserve the task"]).completeEvents,
        fragmentFixture("text", "usage-floor-answer", ["Continued"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)
      expect(requests.map((request) => request.querySource)).toEqual(["compact", "repl_main_thread"])
      expect((yield* session.context(sessionID))[0]).toMatchObject({
        type: "compaction",
        summary: "## Goal\n- Preserve the task",
      })
    }),
  )

  it.effect("replans an overflowing OMP summary window without dropping the earliest task", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      response = fragmentFixture("text", "text-window-earlier", ["Earlier answer"]).completeEvents
      const original = "EARLIEST TASK: preserve this. " + "examine file contents ".repeat(12000) + "END OF TASK"
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: original }),
        resume: false,
      })
      yield* session.resume(sessionID)
      currentModel = Model.make({
        provider: "fake",
        id: "window-summary",
        route: OpenAIChat.route,
        defaults: { limits: { context: 64000, output: 4000 } },
      })
      requests.length = 0
      const summaries = Array.from({ length: 12 }, (_, i) => "## Goal\n- EARLIEST TASK preserved, window " + (i + 1))
      responses = [
        [LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" })],
        ...summaries.map((summary, i) => fragmentFixture("text", "text-window-" + i, [summary]).completeEvents),
      ]
      yield* session.compact({ sessionID })
      expect(requests.every((request) => request.querySource === "compact")).toBe(true)
      expect(userTexts(requests[0]!)[0]).toContain("EARLIEST TASK")
      const windows = requests.slice(1).map((request) => userTexts(request)[0]!)
      expect(windows.length).toBeGreaterThan(1)
      const conversation = windows.map((window, i) => {
        if (i > 0) expect(window).toContain("<previous-summary>\n" + summaries[i - 1] + "\n</previous-summary>")
        return window.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/)![1]
      }).join("")
      expect(conversation).toContain(original)
      expect(conversation.indexOf("Earlier answer")).toBeGreaterThan(conversation.indexOf("END OF TASK"))
      expect((yield* session.context(sessionID))[0]).toMatchObject({
        type: "compaction",
        summary: summaries[windows.length - 1],
      })
    }),
  )

  it.effect("stops proactive autocompact after three consecutive failures", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const circuitSessionID = SessionV2.ID.make("ses_runner_compaction_circuit")
      yield* insertSession(circuitSessionID)
      response = fragmentFixture("text", "text-circuit-earlier", ["Earlier answer"]).completeEvents
      yield* session.prompt({
        sessionID: circuitSessionID,
        prompt: Prompt.make({ text: "Earlier question ".repeat(180) }),
        resume: false,
      })
      yield* session.resume(circuitSessionID)

      currentModel = compactModel
      requests.length = 0
      for (const attempt of [1, 2, 3]) {
        responses = [
          [LLMEvent.providerError({ message: `summary failure ${attempt}` })],
          fragmentFixture("text", `text-circuit-${attempt}`, [`Continued ${attempt}`]).completeEvents,
        ]
        yield* session.prompt({
          sessionID: circuitSessionID,
          prompt: Prompt.make({ text: `Recent exact request ${attempt} `.repeat(attempt === 1 ? 180 : 10) }),
          resume: false,
        })
        yield* session.resume(circuitSessionID)
      }

      responses = [fragmentFixture("text", "text-circuit-final", ["Continued without summary"]).completeEvents]
      yield* session.prompt({
        sessionID: circuitSessionID,
        prompt: Prompt.make({ text: "Newest exact request ".repeat(10) }),
        resume: false,
      })
      yield* session.resume(circuitSessionID)

      expect(requests.map((request) => request.querySource)).toEqual([
        "compact",
        "repl_main_thread",
        "compact",
        "repl_main_thread",
        "compact",
        "repl_main_thread",
        "repl_main_thread",
      ])
      expect((yield* session.context(circuitSessionID)).some((message) => message.type === "compaction")).toBe(false)
    }),
  )

  it.effect("resets proactive autocompact failures after a successful summary", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const resetSessionID = SessionV2.ID.make("ses_runner_compaction_reset")
      yield* insertSession(resetSessionID)
      response = fragmentFixture("text", "text-reset-earlier", ["Earlier answer"]).completeEvents
      yield* session.prompt({
        sessionID: resetSessionID,
        prompt: Prompt.make({ text: "Earlier question ".repeat(180) }),
        resume: false,
      })
      yield* session.resume(resetSessionID)

      currentModel = Model.make({ ...compactModel, route: OpenAIChat.route.with({ limits: { context: 4_000, output: 50, autoCompactTokens: 1_500 } }) })
      requests.length = 0
      const run = (name: string, prompt: string, summary: LLMEvent[]) =>
        Effect.gen(function* () {
          const requestCount = requests.length
          responses = [summary, fragmentFixture("text", `text-reset-${name}`, [`Continued ${name}`]).completeEvents]
          yield* session.prompt({ sessionID: resetSessionID, prompt: Prompt.make({ text: prompt }), resume: false })
          yield* session.resume(resetSessionID)
          expect({ name, sources: requests.slice(requestCount).map((request) => request.querySource) }).toEqual({
            name,
            sources: ["compact", "repl_main_thread"],
          })
        })

      yield* run("failure-1", "First exact request ".repeat(180), [
        LLMEvent.providerError({ message: "summary failure 1" }),
      ])
      yield* run("failure-2", "Second exact request ".repeat(10), [
        LLMEvent.providerError({ message: "summary failure 2" }),
      ])
      yield* run(
        "success-1",
        "Third exact request ".repeat(10),
        fragmentFixture("text", "text-reset-summary-1", ["## Objective\n- Reset failures"]).completeEvents,
      )
      yield* run("failure-3", "Fourth exact request ".repeat(180), [
        LLMEvent.providerError({ message: "summary failure 3" }),
      ])
      yield* run("failure-4", "Fifth exact request ".repeat(10), [
        LLMEvent.providerError({ message: "summary failure 4" }),
      ])

      expect((yield* session.context(resetSessionID))[0]).toMatchObject({
        type: "compaction",
        summary: "## Objective\n- Reset failures",
      })
    }),
  )

  it.effect("forces one compaction and retries after provider context overflow", () =>
    Effect.gen(function* () {
      const session = yield* setupOverflowRecovery
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" }),
        ],
        fragmentFixture("text", "text-summary", ["## Objective\n- Recover overflow"]).completeEvents,
        fragmentFixture("text", "text-final", ["Recovered"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(userTexts(requests[1]).at(-1)).toContain("## Goal")
      expect(userTexts(requests[2])[0]).toContain("## Objective\n- Recover overflow")
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "compaction", summary: "## Objective\n- Recover overflow", tokenEstimate: { decision: { trigger: "overflow" } } },
        { type: "assistant", finish: "stop" },
      ])
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "compaction" },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("persists a second context overflow after one recovery", () =>
    Effect.gen(function* () {
      const session = yield* setupOverflowRecovery
      const overflow = () => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" }),
      ]
      responses = [
        overflow(),
        fragmentFixture("text", "text-summary", ["## Objective\n- Recover once"]).completeEvents,
        overflow(),
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "compaction" },
        { type: "assistant", finish: "error", error: { message: "prompt too long" } },
      ])
    }),
  )

  it.effect("recovers once from a raw context overflow failure", () =>
    Effect.gen(function* () {
      const session = yield* setupOverflowRecovery
      responseStream = Stream.fail(
        new LLMError({
          module: "test",
          method: "stream",
          reason: new InvalidRequestReason({
            message: "prompt too long",
            classification: "context-overflow",
          }),
        }),
      )
      responses = [
        fragmentFixture("text", "text-summary", ["## Objective\n- Recover raw overflow"]).completeEvents,
        fragmentFixture("text", "text-final", ["Recovered"]).completeEvents,
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "compaction", summary: "## Objective\n- Recover raw overflow" },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("publishes the original overflow when recovery summarization fails", () =>
    Effect.gen(function* () {
      const session = yield* setupOverflowRecovery
      responses = [
        [LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" })],
        [LLMEvent.providerError({ message: "summary unavailable" })],
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      const context = yield* session.context(sessionID)
      expect(context.some((message) => message.type === "compaction")).toBe(false)
      expect(context.filter((message) => message.metadata?.compactionFailure)).toMatchObject([
        { type: "synthetic", metadata: { modelVisible: false, compactionFailure: { reason: "auto" } } },
      ])
      expect(context.filter((message) => message.metadata?.modelVisible !== false).slice(-2)).toMatchObject([
        { type: "user", text: "Continue" },
        { type: "assistant", finish: "error", error: { message: "prompt too long" } },
      ])
    }),
  )

  it.effect("interrupts overflow recovery while the summary provider is running", () =>
    Effect.gen(function* () {
      const session = yield* setupOverflowRecovery
      responses = [
        [LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" })],
        fragmentFixture("text", "text-summary", ["## Objective\n- Interrupted"]).completeEvents,
      ]
      const firstGate = yield* Deferred.make<void>()
      const summaryGate = yield* Deferred.make<void>()
      streamGate = firstGate
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (requests.length < 1) yield* Effect.yieldNow
      streamGate = summaryGate
      yield* Deferred.succeed(firstGate, undefined)
      while (requests.length < 2) yield* Effect.yieldNow

      yield* session.interrupt(sessionID)
      expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
      streamGate = undefined
      expect(requests).toHaveLength(2)
      expect((yield* session.context(sessionID)).some((message) => message.type === "compaction")).toBe(false)
    }),
  )

  it.effect("preserves effective System updates while compaction rebaseline is blocked", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })

      requests.length = 0
      response = []
      yield* session.resume(sessionID)
      systemBaseline = "Changed context"
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* session.resume(sessionID)
      const compactionID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Compaction.Started, {
        sessionID,
        messageID: compactionID,
        timestamp: DateTime.makeUnsafe(1),
        reason: "manual",
      })
      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        messageID: compactionID,
        timestamp: DateTime.makeUnsafe(2),
        reason: "manual",
        text: "summary",
        recent: "",
      })
      systemUnavailable = true
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Third" }), resume: false })
      yield* session.resume(sessionID)

      expect(requests.at(-1)?.system.map((part) => part.text)).toEqual(["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)])
      expect(systemTexts(requests.at(-1)!)).toContain("Changed context")
    }),
  )

  it.effect("projects reasoning and tool events without executing or continuing tools", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Use tools" }), resume: false })

      requests.length = 0
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id: "reasoning-1" }),
        LLMEvent.reasoningDelta({ id: "reasoning-1", text: "Think" }),
        LLMEvent.reasoningEnd({ id: "reasoning-1" }),
        LLMEvent.toolInputStart({ id: "call-error", name: "write" }),
        LLMEvent.toolInputDelta({ id: "call-error", name: "write", text: '{"path":"README.md"}' }),
        LLMEvent.toolInputEnd({ id: "call-error", name: "write" }),
        LLMEvent.toolCall({ id: "call-error", name: "write", input: { path: "README.md" }, providerExecuted: true }),
        LLMEvent.toolError({ id: "call-error", name: "write", message: "Denied" }),
        LLMEvent.toolResult({ id: "call-error", name: "write", result: { type: "error", value: "Denied" } }),
        LLMEvent.toolCall({
          id: "call-provider",
          name: "web_search",
          input: { query: "hello" },
          providerExecuted: true,
          providerMetadata: { fake: { source: "provider" } },
        }),
        LLMEvent.toolResult({
          id: "call-provider",
          name: "web_search",
          result: {
            type: "content",
            value: [
              { type: "text", text: "Hello" },
              { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "hello.png" },
            ],
          },
          providerExecuted: true,
          providerMetadata: { fake: { source: "provider" } },
        }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "tool-calls",
          usage: {
            inputTokens: 10,
            nonCachedInputTokens: 8,
            outputTokens: 4,
            reasoningTokens: 1,
            cacheReadInputTokens: 2,
          },
        }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "GoalTool"])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Use tools" },
        {
          type: "assistant",
          finish: "tool-calls",
          tokens: { input: 8, output: 3, reasoning: 1, cache: { read: 2, write: 0 } },
          content: [
            { type: "reasoning", id: "reasoning-1", text: "Think" },
            {
              type: "tool",
              id: "call-error",
              name: "write",
              state: {
                status: "error",
                input: { path: "README.md" },
                error: { type: "unknown", message: "Denied" },
              },
            },
            {
              type: "tool",
              id: "call-provider",
              name: "web_search",
              provider: { executed: true, metadata: { fake: { source: "provider" } } },
              state: {
                status: "completed",
                input: { query: "hello" },
                structured: {},
                content: [
                  { type: "text", text: "Hello" },
                  { type: "file", mime: "image/png", uri: "data:image/png;base64,aGVsbG8=", name: "hello.png" },
                ],
              },
            },
          ],
        },
      ])
    }),
  )

  it.effect("continues with reloaded history after durably settling one local tool call", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Echo this" }), resume: false })

      requests.length = 0
      authorizations.length = 0
      executions.length = 0
      streamGate = undefined
      streamStarted = undefined
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-echo", name: "echo", input: { text: "hello" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-final" }),
          LLMEvent.textDelta({ id: "text-final", text: "Done" }),
          LLMEvent.textEnd({ id: "text-final" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
      expect(authorizations).toMatchObject([{ sessionID, toolCallID: "call-echo" }])
      expect(executions).toEqual(["hello"])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Echo this" },
        {
          type: "assistant",
          finish: "tool-calls",
          content: [
            {
              type: "tool",
              id: "call-echo",
              name: "echo",
              state: {
                status: "completed",
                input: { text: "hello" },
                structured: { text: "hello" },
                content: [{ type: "text", text: "hello" }],
              },
            },
          ],
        },
        { type: "assistant", finish: "stop", content: [{ type: "text", id: "text-final", text: "Done" }] },
      ])
    }),
  )

  it.effect("discovers a deferred tool through ToolSearch before executing it on the next provider turn", () =>
    Effect.gen(function* () {
      yield* setup
      currentModel = deferredModel
      const registry = yield* ToolRegistry.Service
      const deferredContexts: Tool.Context[] = []
      yield* registry.register({
        [ToolSearchTool.name]: ToolSearchTool.tool,
        deferred_echo: Tool.make({
          description: "Echo text after deferred discovery",
          searchHint: "deferred echo text",
          shouldDefer: true,
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ text }, context) =>
            Effect.sync(() => {
              deferredContexts.push(context)
              return { text }
            }),
          toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
        }),
      })
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Discover and call deferred echo" }),
        resume: false,
      })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-search", name: ToolSearchTool.name, input: { query: "select:deferred_echo" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-deferred", name: "deferred_echo", input: { text: "hello" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-deferred-final" }),
          LLMEvent.textDelta({ id: "text-deferred-final", text: "Done" }),
          LLMEvent.textEnd({ id: "text-deferred-final" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "ToolSearch"])
      expect(requests[0]?.http?.headers?.["anthropic-beta"]).toContain("advanced-tool-use-2025-11-20")
      expect(requests[1]?.tools.map((tool) => [tool.name, tool.deferLoading])).toEqual([
        ["defect", undefined],
        ["deferred_echo", true],
        ["echo", undefined],
        ["ToolSearch", undefined],
      ])
      expect(
        requests[1]?.messages
          .flatMap((message) => message.content)
          .find((part) => part.type === "tool-result" && part.name === ToolSearchTool.name),
      ).toMatchObject({
        result: { type: "content", value: [{ type: "tool-reference", name: "deferred_echo" }] },
      })
      expect(deferredContexts).toMatchObject([{ sessionID, toolCallID: "call-deferred" }])
    }),
  )

  it.effect("persists one deferred-tool pool delta and reconstructs it on the next drain", () =>
    Effect.gen(function* () {
      yield* setup
      currentModel = deferredModel
      const previousUserType = process.env.USER_TYPE
      process.env.USER_TYPE = "ant"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousUserType === undefined) delete process.env.USER_TYPE
          else process.env.USER_TYPE = previousUserType
        }),
      )
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        [ToolSearchTool.name]: ToolSearchTool.tool,
        deferred_delta: Tool.make({
          description: "Deferred tool used to verify durable pool announcements",
          shouldDefer: true,
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.succeed({}),
        }),
      })
      const session = yield* SessionV2.Service
      const stop = (id: string) => [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        LLMEvent.textDelta({ id, text: "Done" }),
        LLMEvent.textEnd({ id }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First drain" }), resume: false })
      requests.length = 0
      responses = [stop("text-delta-first")]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.filter((message) => message.metadata?.deferredToolsDelta)).toMatchObject([
        {
          role: "user",
          metadata: { deferredToolsDelta: { addedNames: ["GoalTool", "deferred_delta"], removedNames: [] } },
        },
      ])
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toMatchObject([
        { metadata: { deferredToolsDelta: { addedNames: ["GoalTool", "deferred_delta"], removedNames: [] } } },
      ])

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second drain" }), resume: false })
      requests.length = 0
      responses = [stop("text-delta-second")]
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.filter((message) => message.metadata?.deferredToolsDelta)).toHaveLength(1)
      expect((yield* session.context(sessionID)).filter((message) => message.type === "synthetic")).toHaveLength(1)
    }),
  )

  it.effect("persists agent pool deltas and re-announces the full pool after compaction", () =>
    Effect.gen(function* () {
      yield* setup
      const previous = process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES
      process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = "true"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES
          else process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = previous
        }),
      )
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        task: Tool.make({
          description: "Launch an agent",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.succeed({}),
        }),
      })
      const agents = yield* AgentV2.Service
      const pool = { ids: ["zeta", "alpha"] }
      yield* agents.transform((draft) => {
        pool.ids.forEach((id) =>
          draft.update(AgentV2.ID.make(id), (agent) => {
            agent.description = `${id} description`
            agent.mode = "subagent"
          }),
        )
      })
      const stop = (id: string) => fragmentFixture("text", id, ["Done"]).completeEvents
      const session = yield* SessionV2.Service

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First agent pool" }), resume: false })
      requests.length = 0
      response = stop("text-agent-listing-first")
      yield* session.resume(sessionID)

      expect(requests[0]?.messages.filter((message) => message.metadata?.agentListingDelta)).toMatchObject([
        {
          role: "user",
          metadata: {
            agentListingDelta: {
              addedTypes: ["alpha", "zeta"],
              removedTypes: [],
              isInitial: true,
            },
          },
        },
      ])

      pool.ids = ["beta", "alpha"]
      yield* agents.reload()
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Changed agent pool" }), resume: false })
      requests.length = 0
      response = stop("text-agent-listing-second")
      yield* session.resume(sessionID)

      expect(requests[0]?.messages.filter((message) => message.metadata?.agentListingDelta).at(-1)).toMatchObject({
        role: "user",
        metadata: {
          agentListingDelta: {
            addedTypes: ["beta"],
            removedTypes: ["zeta"],
            isInitial: false,
          },
        },
      })
      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.agentListingDelta,
      )
      expect(beforeReplay).toHaveLength(2)

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.agentListingDelta,
        ),
      ).toEqual(beforeReplay)

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "After replay" }), resume: false })
      requests.length = 0
      response = stop("text-agent-listing-replay")
      yield* session.resume(sessionID)
      expect(requests[0]?.messages.filter((message) => message.metadata?.agentListingDelta)).toHaveLength(2)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.agentListingDelta,
        ),
      ).toHaveLength(2)

      requests.length = 0
      response = fragmentFixture("text", "text-agent-listing-summary", [
        "## Objective\n- Preserve agent pool",
      ]).completeEvents
      yield* session.compact({ sessionID })
      const compactListing = (yield* session.context(sessionID)).find(
        (message) =>
          message.type === "synthetic" &&
          typeof message.metadata?.compactionAttachment === "object" &&
          message.metadata.compactionAttachment !== null &&
          "type" in message.metadata.compactionAttachment &&
          message.metadata.compactionAttachment.type === "agent_listing_delta",
      )
      expect(compactListing).toMatchObject({
        text: expect.stringContaining("Available agent types for the Agent tool:"),
        metadata: {
          agentListingDelta: {
            addedTypes: ["alpha", "beta"],
            removedTypes: [],
            isInitial: true,
          },
          compactionAttachment: { type: "agent_listing_delta" },
        },
      })

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).find(
          (message) =>
            message.type === "synthetic" &&
            typeof message.metadata?.compactionAttachment === "object" &&
            message.metadata.compactionAttachment !== null &&
            "type" in message.metadata.compactionAttachment &&
            message.metadata.compactionAttachment.type === "agent_listing_delta",
        ),
      ).toEqual(compactListing)

      requests.length = 0
      response = stop("text-agent-listing-after-compact")
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue after compact" }), resume: false })
      yield* session.resume(sessionID)
      expect(userTexts(requests[0]!).join("\n")).toContain("- alpha: alpha description (Tools: All tools)")
      expect(userTexts(requests[0]!).join("\n")).toContain("- beta: beta description (Tools: All tools)")
    }),
  )

  it.effect("persists MCP instruction deltas and re-announces the full connected pool after compaction", () =>
    Effect.gen(function* () {
      yield* setup
      const previous = process.env.CLAUDE_CODE_MCP_INSTR_DELTA
      process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "true"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.CLAUDE_CODE_MCP_INSTR_DELTA
          else process.env.CLAUDE_CODE_MCP_INSTR_DELTA = previous
        }),
      )
      const stop = (id: string) => fragmentFixture("text", id, ["Done"]).completeEvents
      const session = yield* SessionV2.Service
      mcpServers = [
        { name: "zeta", instructions: "Use zeta tools." },
        { name: "silent" },
        { name: "alpha", instructions: "Use alpha tools." },
      ]

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First MCP pool" }), resume: false })
      requests.length = 0
      response = stop("text-mcp-instructions-first")
      yield* session.resume(sessionID)

      expect(requests[0]?.messages.filter((message) => message.metadata?.mcpInstructionsDelta)).toMatchObject([
        {
          role: "user",
          metadata: {
            mcpInstructionsDelta: {
              addedNames: ["alpha", "zeta"],
              addedBlocks: ["## alpha\nUse alpha tools.", "## zeta\nUse zeta tools."],
              removedNames: [],
            },
          },
        },
      ])
      expect(userTexts(requests[0]!).join("\n")).toContain("# MCP Server Instructions")

      mcpServers = [
        { name: "silent" },
        { name: "alpha", instructions: "Use alpha tools." },
        { name: "beta", instructions: "Use beta tools." },
      ]
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Changed MCP pool" }), resume: false })
      requests.length = 0
      response = stop("text-mcp-instructions-second")
      yield* session.resume(sessionID)

      expect(requests[0]?.messages.filter((message) => message.metadata?.mcpInstructionsDelta).at(-1)).toMatchObject({
        role: "user",
        metadata: {
          mcpInstructionsDelta: {
            addedNames: ["beta"],
            addedBlocks: ["## beta\nUse beta tools."],
            removedNames: ["zeta"],
          },
        },
      })
      const beforeReplay = (yield* session.context(sessionID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.mcpInstructionsDelta,
      )
      expect(beforeReplay).toHaveLength(2)

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.mcpInstructionsDelta,
        ),
      ).toEqual(beforeReplay)

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "After MCP replay" }), resume: false })
      requests.length = 0
      response = stop("text-mcp-instructions-replay")
      yield* session.resume(sessionID)
      expect(requests[0]?.messages.filter((message) => message.metadata?.mcpInstructionsDelta)).toHaveLength(2)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.mcpInstructionsDelta,
        ),
      ).toHaveLength(2)

      requests.length = 0
      response = fragmentFixture("text", "text-mcp-instructions-summary", [
        "## Objective\n- Preserve MCP instructions",
      ]).completeEvents
      yield* session.compact({ sessionID })
      const compactInstructions = (yield* session.context(sessionID)).find(
        (message) =>
          message.type === "synthetic" &&
          typeof message.metadata?.compactionAttachment === "object" &&
          message.metadata.compactionAttachment !== null &&
          "type" in message.metadata.compactionAttachment &&
          message.metadata.compactionAttachment.type === "mcp_instructions_delta",
      )
      expect(compactInstructions).toMatchObject({
        text: expect.stringContaining("# MCP Server Instructions"),
        metadata: {
          mcpInstructionsDelta: {
            addedNames: ["alpha", "beta"],
            addedBlocks: ["## alpha\nUse alpha tools.", "## beta\nUse beta tools."],
            removedNames: [],
          },
          compactionAttachment: { type: "mcp_instructions_delta" },
        },
      })

      yield* replaySessionProjection(sessionID)
      expect(
        (yield* session.context(sessionID)).find(
          (message) =>
            message.type === "synthetic" &&
            typeof message.metadata?.compactionAttachment === "object" &&
            message.metadata.compactionAttachment !== null &&
            "type" in message.metadata.compactionAttachment &&
            message.metadata.compactionAttachment.type === "mcp_instructions_delta",
        ),
      ).toEqual(compactInstructions)

      requests.length = 0
      response = stop("text-mcp-instructions-after-compact")
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue after compact" }), resume: false })
      yield* session.resume(sessionID)
      expect(userTexts(requests[0]!).join("\n")).toContain("## alpha\nUse alpha tools.")
      expect(userTexts(requests[0]!).join("\n")).toContain("## beta\nUse beta tools.")
    }),
  )

  it.effect("does not query MCP instructions while the Claude delta gate is disabled", () =>
    Effect.gen(function* () {
      yield* setup
      const previousDelta = process.env.CLAUDE_CODE_MCP_INSTR_DELTA
      const previousUserType = process.env.USER_TYPE
      process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "false"
      process.env.USER_TYPE = "ant"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousDelta === undefined) delete process.env.CLAUDE_CODE_MCP_INSTR_DELTA
          else process.env.CLAUDE_CODE_MCP_INSTR_DELTA = previousDelta
          if (previousUserType === undefined) delete process.env.USER_TYPE
          else process.env.USER_TYPE = previousUserType
        }),
      )
      mcpServers = [{ name: "alpha", instructions: "Use alpha tools." }]
      const session = yield* SessionV2.Service

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Gate disabled" }), resume: false })
      response = fragmentFixture("text", "text-mcp-instructions-disabled", ["Done"]).completeEvents
      yield* session.resume(sessionID)

      expect(mcpListCalls).toBe(0)
      expect(requests[0]?.messages.some((message) => message.metadata?.mcpInstructionsDelta)).toBe(false)
    }),
  )

  it.effect("reloads a model switch before a tool-driven continuation turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Echo this" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-echo", name: "echo", input: { text: "hello" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      toolExecutionGate = yield* Deferred.make<void>()
      toolExecutionsStarted = yield* Deferred.make<void>()
      toolExecutionsReady = 1
      const run = yield* Effect.forkChild(session.resume(sessionID))
      yield* Deferred.await(toolExecutionsStarted)
      yield* events.publish(SessionEvent.ModelSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: DateTime.makeUnsafe(1),
        model: { id: ModelV2.ID.make("replacement"), providerID: ProviderV2.ID.make("fake") },
      })
      systemBaseline = "Replacement context"
      yield* Deferred.succeed(toolExecutionGate, undefined)
      yield* Fiber.join(run)

      expect(requests.map((request) => request.model)).toEqual([model, replacementModel])
      expect(requests.map((request) => request.system.map((part) => part.text))).toEqual([
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(model)],
        ["Initial context", TaskNotification.reportingGuidance, modelIdentity(replacementModel)],
      ])
      expect(systemTexts(requests[1]!)).toContain("Replacement context")
    }),
  )

  it.effect("restores durable reasoning provider metadata in a second-turn request", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Think first" }), resume: false })

      requests.length = 0
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id: "reasoning-anthropic" }),
        LLMEvent.reasoningDelta({ id: "reasoning-anthropic", text: "Signed thought" }),
        LLMEvent.reasoningEnd({ id: "reasoning-anthropic", providerMetadata: { anthropic: { signature: "sig_1" } } }),
        LLMEvent.reasoningStart({
          id: "reasoning-openai",
          providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: null } },
        }),
        LLMEvent.reasoningDelta({ id: "reasoning-openai", text: "Encrypted thought" }),
        LLMEvent.reasoningEnd({
          id: "reasoning-openai",
          providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
        }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* session.resume(sessionID)
      yield* replaySessionProjection(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Think first" },
        {
          type: "assistant",
          content: [
            { type: "reasoning", text: "Signed thought", providerMetadata: { anthropic: { signature: "sig_1" } } },
            {
              type: "reasoning",
              text: "Encrypted thought",
              providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
            },
          ],
        },
      ])

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      response = []
      yield* session.resume(sessionID)

      expect(requests[1]?.messages[1]?.content).toEqual([
        { type: "reasoning", text: "Signed thought", providerMetadata: { anthropic: { signature: "sig_1" } } },
        {
          type: "reasoning",
          text: "Encrypted thought",
          providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
        },
      ])
    }),
  )

  it.effect("replays durable provider-executed tool results inline in a second-turn request", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Search first" }), resume: false })

      requests.length = 0
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({
          id: "hosted-search",
          name: "web_search",
          input: { query: "Effect" },
          providerExecuted: true,
          providerMetadata: { openai: { itemId: "hosted-search" } },
        }),
        LLMEvent.toolResult({
          id: "hosted-search",
          name: "web_search",
          result: { type: "json", value: [{ title: "Effect" }] },
          providerExecuted: true,
          providerMetadata: { anthropic: { blockType: "web_search_tool_result" } },
        }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      yield* session.resume(sessionID)
      yield* replaySessionProjection(sessionID)

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue" }), resume: false })
      response = []
      yield* session.resume(sessionID)

      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"])
      expect(requests[1]?.messages[1]?.content).toMatchObject([
        {
          type: "tool-call",
          id: "hosted-search",
          name: "web_search",
          input: { query: "Effect" },
          providerExecuted: true,
          providerMetadata: { openai: { itemId: "hosted-search" } },
        },
        {
          type: "tool-result",
          id: "hosted-search",
          name: "web_search",
          result: { type: "json", value: [{ title: "Effect" }] },
          providerExecuted: true,
          providerMetadata: { anthropic: { blockType: "web_search_tool_result" } },
        },
      ])
    }),
  )

  it.effect("starts recorded local tools eagerly and awaits settlement before continuing", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Echo five times" }), resume: false })

      requests.length = 0
      executions.length = 0
      toolExecutionGate = yield* Deferred.make<void>()
      toolExecutionsStarted = yield* Deferred.make<void>()
      const providerGate = yield* Deferred.make<void>()
      response = []
      responses = undefined
      const initial = Stream.fromIterable([
        LLMEvent.stepStart({ index: 0 }),
        ...Array.from({ length: 5 }, (_, index) =>
          LLMEvent.toolCall({ id: `call-echo-${index}`, name: "echo", input: { text: `${index}` } }),
        ),
      ])
      const final = Stream.fromIterable([
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ])
      streamGate = undefined
      responseStream = Stream.concat(
        initial,
        Stream.fromEffect(Deferred.await(providerGate)).pipe(Stream.flatMap(() => final)),
      )

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(toolExecutionsStarted)

      expect(executions).toHaveLength(5)
      expect(maxActiveToolExecutions).toBe(5)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Echo five times" },
        {
          type: "assistant",
          content: Array.from({ length: 5 }, (_, index) => ({
            type: "tool",
            id: `call-echo-${index}`,
            state: { status: "running", input: { text: `${index}` } },
          })),
        },
      ])

      yield* Deferred.succeed(providerGate, undefined)
      yield* Effect.yieldNow
      expect(requests).toHaveLength(1)

      yield* Deferred.succeed(toolExecutionGate, undefined)
      yield* Fiber.join(run)
      toolExecutionGate = undefined
      toolExecutionsStarted = undefined

      expect(executions).toHaveLength(5)
      expect(maxActiveToolExecutions).toBe(5)
      expect(requests).toHaveLength(2)
    }),
  )

  it.effect("settles repeated provider-local tool call IDs against their owning assistant messages", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Echo twice" }), resume: false })

      requests.length = 0
      executions.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "tool_0", name: "echo", input: { text: "first" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "tool_0", name: "echo", input: { text: "second" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [],
      ]

      yield* session.resume(sessionID)

      expect(executions).toEqual(["first", "second"])
      expect(requests).toHaveLength(3)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Echo twice" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "tool_0",
              state: { status: "completed", structured: { text: "first" }, content: [{ type: "text", text: "first" }] },
            },
          ],
        },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "tool_0",
              state: {
                status: "completed",
                structured: { text: "second" },
                content: [{ type: "text", text: "second" }],
              },
            },
          ],
        },
      ])

      yield* replaySessionProjection(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Echo twice" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "tool_0",
              state: { status: "completed", structured: { text: "first" }, content: [{ type: "text", text: "first" }] },
            },
          ],
        },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "tool_0",
              state: {
                status: "completed",
                structured: { text: "second" },
                content: [{ type: "text", text: "second" }],
              },
            },
          ],
        },
      ])
    }),
  )

  it.effect("joins concurrent resume calls into one active provider run", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run once" }), resume: false })

      requests.length = 0
      responses = undefined
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "text-once" }),
        LLMEvent.textDelta({ id: "text-once", text: "Once" }),
        LLMEvent.textEnd({ id: "text-once" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      const second = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Effect.yieldNow

      expect(requests).toHaveLength(1)
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(1)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Run once" },
        { type: "assistant", finish: "stop", content: [{ type: "text", id: "text-once", text: "Once" }] },
      ])
    }),
  )

  it.effect("steers an active provider turn with newly recorded prompts", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Change direction" }) })
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      streamGate = undefined
      streamStarted = undefined
      yield* Effect.yieldNow

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]!)).toEqual(["Start working"])
      expect(userTexts(requests[1]!)).toEqual(["Start working", "Change direction"])
      expect((yield* session.context(sessionID)).map((message) => message.type)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ])
    }),
  )

  it.effect("promotes queued input after continuation ends", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-echo", name: "echo", input: { text: "hello" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Wait until continuation ends" }),
        delivery: "queue",
      })
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(3)
      expect(userTexts(requests[0]!)).toEqual(["Start working"])
      expect(userTexts(requests[1]!)).toEqual(["Start working"])
      expect(userTexts(requests[2]!)).toEqual(["Start working", "Wait until continuation ends"])
    }),
  )

  it.effect("preserves durable queued input for a later wake after interruption", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interrupt current work" }), resume: false })

      requests.length = 0
      responses = [
        [],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run after interrupt" }),
        delivery: "queue",
      })
      yield* session.interrupt(sessionID)
      expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
      expect(requests).toHaveLength(1)
      expect(yield* SessionInput.hasPending(db, sessionID, "queue")).toBe(true)
      const resumed = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (requests.length < 2) yield* Effect.yieldNow
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(resumed)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]!)).toEqual(["Interrupt current work"])
      expect(userTexts(requests[1]!)).toEqual(["Interrupt current work", "Run after interrupt"])
    }),
  )

  it.effect("preserves durable steering input for a later resume after interruption", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interrupt current work" }), resume: false })

      requests.length = 0
      responses = [
        [],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Steer after interrupt" }),
      })
      yield* session.interrupt(sessionID)
      expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
      expect(requests).toHaveLength(1)
      expect(yield* SessionInput.hasPending(db, sessionID, "steer")).toBe(true)

      const resumed = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (requests.length < 2) yield* Effect.yieldNow
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(resumed)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]!)).toEqual(["Interrupt current work"])
      expect(userTexts(requests[1]!)).toEqual(["Interrupt current work", "Steer after interrupt"])
    }),
  )

  it.effect("promotes queued inputs one at a time in FIFO order", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Queue first" }), delivery: "queue" })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Queue second" }), delivery: "queue" })
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(3)
      expect(userTexts(requests[0]!)).toEqual(["Start working"])
      expect(userTexts(requests[1]!)).toEqual(["Start working", "Queue first"])
      expect(userTexts(requests[2]!)).toEqual(["Start working", "Queue first", "Queue second"])
    }),
  )

  it.effect("starts each queued prompt with its own durable execution settings", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Run first invocation",
          execution: { maxTurns: 1, taskBudget: 1_000, thinking: { type: "disabled" }, effort: "low" },
        }),
        resume: false,
      })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Run queued invocation",
          execution: { maxTurns: 2, taskBudget: 2_000, thinking: { type: "adaptive" }, effort: "high" },
        }),
        delivery: "queue",
        resume: false,
      })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-queued", name: "echo", input: { text: "queued" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(3)
      expect(requests.map((request) => request.thinking)).toEqual([
        { type: "disabled" },
        { type: "adaptive" },
        { type: "adaptive" },
      ])
      expect(requests.map((request) => request.effort)).toEqual(["low", "high", "high"])
      expect(requests.map((request) => request.providerOptions?.anthropic?.taskBudget)).toEqual([
        { total: 1_000 },
        { total: 2_000 },
        { total: 2_000 },
      ])
      expect(userTexts(requests[0]!)).toEqual(["Run first invocation"])
      expect(userTexts(requests[1]!)).toEqual(["Run first invocation", "Run queued invocation"])
      expect(executions).toContain("queued")
      expect(yield* SessionInput.hasPending((yield* Database.Service).db, sessionID, "queue")).toBe(false)
    }),
  )

  it.effect("promotes queued input after steering continuation ends", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start steering" }), resume: false })
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Queue for later" }),
        delivery: "queue",
        resume: false,
      })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]!)).toEqual(["Start steering"])
      expect(userTexts(requests[1]!)).toEqual(["Start steering", "Queue for later"])
    }),
  )

  it.effect("promotes steers before the next queued input", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      const firstGate = yield* Deferred.make<void>()
      const secondGate = yield* Deferred.make<void>()
      streamGate = firstGate

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (requests.length < 1) yield* Effect.yieldNow
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Queue first" }), delivery: "queue" })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Queue second" }), delivery: "queue" })
      streamGate = secondGate
      yield* Deferred.succeed(firstGate, undefined)
      while (requests.length < 2) yield* Effect.yieldNow
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Steer before next queued input" }) })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Also steer before next queued input" }) })
      yield* Deferred.succeed(secondGate, undefined)
      yield* Fiber.join(first)
      streamGate = undefined

      expect(requests).toHaveLength(4)
      expect(userTexts(requests[0]!)).toEqual(["Start working"])
      expect(userTexts(requests[1]!)).toEqual(["Start working", "Queue first"])
      expect(userTexts(requests[2]!)).toEqual([
        "Start working",
        "Queue first",
        "Steer before next queued input",
        "Also steer before next queued input",
      ])
      expect(userTexts(requests[3]!)).toEqual([
        "Start working",
        "Queue first",
        "Steer before next queued input",
        "Also steer before next queued input",
        "Queue second",
      ])
    }),
  )

  it.effect("coalesces multiple active steering prompts into one continuation turn", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First steer" }) })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second steer" }) })
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      streamGate = undefined
      streamStarted = undefined
      yield* Effect.yieldNow

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[1]!)).toEqual(["Start working", "First steer", "Second steer"])
      yield* (yield* SessionExecution.Service).wake(sessionID)
      yield* Effect.yieldNow
      expect(requests).toHaveLength(2)
    }),
  )

  it.effect("runs steering input accepted while the active provider turn fails", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start working" }), resume: false })

      requests.length = 0
      responses = undefined
      response = []
      streamFailure = providerUnavailable()
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recover with this" }) })
      yield* Deferred.succeed(streamGate, undefined)
      expect(yield* Fiber.join(first).pipe(Effect.flip)).toBe(streamFailure)

      streamFailure = undefined
      streamGate = undefined
      streamStarted = undefined
      const execution = yield* SessionExecution.Service
      yield* execution.wait(sessionID)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[1]!)).toEqual(["Start working", "Recover with this"])
    }),
  )

  it.effect("durably fails local tools left running by a prior process before continuing", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recover interrupted tool" }), resume: false })
      yield* SessionInput.promoteSteers((yield* Database.Service).db, events, sessionID, Number.MAX_SAFE_INTEGER)
      const assistantMessageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        timestamp: yield* DateTime.now,
        agent: "build",
        model: { id: ModelV2.ID.make("fake-model"), providerID: ProviderV2.ID.make("fake") },
      })
      yield* events.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-interrupted",
        name: "echo",
      })
      yield* events.publish(SessionEvent.Tool.Input.Ended, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-interrupted",
        text: '{"text":"stale"}',
      })
      yield* events.publish(SessionEvent.Tool.Called, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-interrupted",
        tool: "echo",
        input: { text: "stale" },
        provider: { executed: false },
      })
      requests.length = 0
      response = []
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Recover interrupted tool" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-interrupted",
              state: {
                status: "error",
                error: { type: "unknown", message: "Tool execution interrupted" },
              },
            },
          ],
        },
      ])
    }),
  )

  it.effect("resumes an interrupted provider turn once with Claude's durable continuation prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recover interrupted turn" }), resume: false })
      yield* SessionInput.promoteSteers((yield* Database.Service).db, events, sessionID, Number.MAX_SAFE_INTEGER)
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        agent: "build",
        model: { id: ModelV2.ID.make("fake-model"), providerID: ProviderV2.ID.make("fake") },
      })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]
      requests.length = 0
      resumeInterruptedTurn = true

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(userTexts(requests[0]!)).toEqual(["Recover interrupted turn", SessionRecovery.CONTINUATION_PROMPT])
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.text === SessionRecovery.CONTINUATION_PROMPT,
        ),
      ).toHaveLength(1)

      requests.length = 0
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(1)
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.text === SessionRecovery.CONTINUATION_PROMPT,
        ),
      ).toHaveLength(1)
    }),
  )

  it.effect("durably fails hosted tools left running by a prior process before continuing inline", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Recover interrupted hosted tool" }),
        resume: false,
      })
      yield* SessionInput.promoteSteers((yield* Database.Service).db, events, sessionID, Number.MAX_SAFE_INTEGER)
      const assistantMessageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        timestamp: yield* DateTime.now,
        agent: "build",
        model: { id: ModelV2.ID.make("fake-model"), providerID: ProviderV2.ID.make("fake") },
      })
      yield* events.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-hosted-interrupted",
        name: "web_search",
      })
      yield* events.publish(SessionEvent.Tool.Input.Ended, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-hosted-interrupted",
        text: '{"query":"stale"}',
      })
      yield* events.publish(SessionEvent.Tool.Called, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-hosted-interrupted",
        tool: "web_search",
        input: { query: "stale" },
        provider: { executed: true, metadata: { openai: { itemId: "call-hosted-interrupted" } } },
      })
      requests.length = 0
      response = []
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant"])
      expect(requests[0]?.messages[1]?.content).toMatchObject([
        {
          type: "tool-call",
          id: "call-hosted-interrupted",
          providerExecuted: true,
          providerMetadata: { openai: { itemId: "call-hosted-interrupted" } },
        },
        { type: "tool-result", id: "call-hosted-interrupted", providerExecuted: true, result: { type: "error" } },
      ])
    }),
  )

  it.effect("durably fails pending tool input left by a prior process before continuing", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Recover interrupted tool input" }),
        resume: false,
      })
      yield* SessionInput.promoteSteers((yield* Database.Service).db, events, sessionID, Number.MAX_SAFE_INTEGER)
      const assistantMessageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        timestamp: yield* DateTime.now,
        agent: "build",
        model: { id: ModelV2.ID.make("fake-model"), providerID: ProviderV2.ID.make("fake") },
      })
      yield* events.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        timestamp: yield* DateTime.now,
        assistantMessageID,
        callID: "call-pending-interrupted",
        name: "echo",
      })
      requests.length = 0
      response = []
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Recover interrupted tool input" },
        { type: "assistant", content: [{ type: "tool", id: "call-pending-interrupted", state: { status: "error" } }] },
      ])
    }),
  )

  it.effect("promotes the first queued input when woken while idle", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Wait in queue" }),
        delivery: "queue",
        resume: false,
      })

      requests.length = 0
      const execution = yield* SessionExecution.Service
      yield* execution.wake(sessionID)
      yield* execution.wait(sessionID)

      expect(requests).toHaveLength(1)
      expect(userTexts(requests[0]!)).toEqual(["Wait in queue"])
    }),
  )

  it.effect("retries inbox input after prompt projection rolls back", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const defect = new Error("fail after prompt promotion")
      let fail = true
      yield* events.project(SessionEvent.Prompted, () => (fail ? Effect.die(defect) : Effect.void))
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Recover promoted input" }), resume: false })

      expect(yield* session.resume(sessionID).pipe(Effect.catchDefect(Effect.succeed))).toBe(defect)
      fail = false
      requests.length = 0
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]

      yield* (yield* SessionExecution.Service).wake(sessionID)
      while (requests.length === 0) yield* Effect.yieldNow

      expect(userTexts(requests[0]!)).toEqual(["Recover promoted input"])
    }),
  )

  it.effect("does not strand a committed promotion when a post-commit listener defects", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* events.listen((event) =>
        event.type === SessionEvent.Prompted.type ? Effect.die("fail after prompt promotion commits") : Effect.void,
      )
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run committed promotion" }),
        resume: false,
      })

      requests.length = 0
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(userTexts(requests[0]!)).toEqual(["Run committed promotion"])
    }),
  )

  it.effect("runs different sessions concurrently", () =>
    Effect.gen(function* () {
      yield* setup
      yield* insertSession(otherSessionID)
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run first" }), resume: false })
      yield* session.prompt({ sessionID: otherSessionID, prompt: Prompt.make({ text: "Run second" }), resume: false })

      requests.length = 0
      responses = undefined
      response = []
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      const second = yield* session.resume(otherSessionID).pipe(Effect.forkChild)
      // Both provider calls must start while the first is still held at its gate.
      yield* waitForRequestCount(2)

      expect(requests).toHaveLength(2)
      expect(requests.map((request) => request.providerOptions?.openai?.promptCacheKey)).toEqual([
        sessionID,
        otherSessionID,
      ])
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      streamGate = undefined
      streamStarted = undefined
    }),
  )

  it.effect("bounds 64-character session prompt cache keys", () =>
    Effect.gen(function* () {
      yield* setup
      const longSessionID = SessionV2.ID.make(`ses_${"a".repeat(64)}`)
      const otherLongSessionID = SessionV2.ID.make(`ses_${"b".repeat(64)}`)
      yield* insertSession(longSessionID)
      yield* insertSession(otherLongSessionID)
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID: longSessionID,
        prompt: Prompt.make({ text: "Run long session" }),
        resume: false,
      })
      yield* session.prompt({
        sessionID: otherLongSessionID,
        prompt: Prompt.make({ text: "Run other long session" }),
        resume: false,
      })

      requests.length = 0
      yield* session.resume(longSessionID)
      yield* session.resume(otherLongSessionID)

      const keys = requests.map((request) => request.providerOptions?.openai?.promptCacheKey)
      expect(keys).toEqual([longSessionID.slice(4), otherLongSessionID.slice(4)])
      expect(keys.every((key) => typeof key === "string" && key.length === 64)).toBe(true)
      expect(keys[0]).not.toBe(keys[1])
    }),
  )

  it.effect("fans out one failed run and allows a later retry", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Retry after failure" }), resume: false })

      requests.length = 0
      responses = undefined
      response = []
      streamFailure = providerUnavailable()
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const first = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      const second = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Effect.yieldNow

      expect(requests).toHaveLength(1)
      yield* Deferred.succeed(streamGate, undefined)
      const [firstExit, secondExit] = yield* Effect.all([Fiber.await(first), Fiber.await(second)])
      expect(secondExit).toEqual(firstExit)

      streamFailure = undefined
      streamGate = undefined
      streamStarted = undefined
      yield* session.resume(sessionID)
      expect(requests).toHaveLength(2)
    }),
  )

  it.effect("durably settles local tool failures before continuing", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call missing" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-missing", name: "missing", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-after-error" }),
          LLMEvent.textDelta({ id: "text-after-error", text: "Recovered" }),
          LLMEvent.textEnd({ id: "text-after-error" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = undefined
      streamStarted = undefined

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call missing" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-missing",
              state: { status: "error", error: { message: "Unknown tool: missing" } },
            },
          ],
        },
        { type: "assistant", finish: "stop", content: [{ type: "text", id: "text-after-error", text: "Recovered" }] },
      ])
    }),
  )

  it.effect("returns unexpected local tool defects to the model and continues", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call defect" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-defect", name: "defect", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-after-defect" }),
          LLMEvent.textDelta({ id: "text-after-defect", text: "Recovered" }),
          LLMEvent.textEnd({ id: "text-after-defect" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(requests[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call defect" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-defect",
              state: {
                status: "error",
                error: { type: "unknown", message: "Tool execution failed: unexpected tool defect" },
              },
            },
          ],
        },
        { type: "assistant", finish: "stop", content: [{ type: "text", text: "Recovered" }] },
      ])
    }),
  )

  it.effect("returns policy-blocked tools to the model and continues", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        blocked: Tool.make({
          description: "Fail because policy blocked execution",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.fail(new PermissionV2.BlockedError({ rules: [] })).pipe(
              Effect.mapError(() => new Tool.Failure({ message: "Permission blocked" })),
            ),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call blocked" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-blocked", name: "blocked", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call blocked" },
        {
          type: "assistant",
          content: [
            { type: "tool", id: "call-blocked", state: { status: "error", error: { message: "Permission blocked" } } },
          ],
        },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("returns declined permission to the model and continues", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        declined: Tool.make({
          description: "Fail because the user declined approval",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.fail(new PermissionV2.DeclinedError()),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call declined" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-declined", name: "declined", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call declined" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-declined",
              state: { status: "error", error: { message: expect.stringContaining("The tool use was rejected") } },
            },
          ],
        },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("returns permission corrections to the model and continues", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({
        corrected: Tool.make({
          description: "Fail with user correction feedback",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.fail(new PermissionV2.CorrectedError({ feedback: "Use another tool" })).pipe(
              Effect.mapError(() => new Tool.Failure({ message: "Use another tool" })),
            ),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call corrected" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-corrected", name: "corrected", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call corrected" },
        {
          type: "assistant",
          content: [
            { type: "tool", id: "call-corrected", state: { status: "error", error: { message: "Use another tool" } } },
          ],
        },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("returns a dismissed question to the model and continues", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      const questions = yield* QuestionV2.Service
      yield* registry.register({
        question: Tool.make({
          description: "Ask the user",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: (_, context) =>
            questions.ask({ sessionID: context.sessionID, questions: [] }).pipe(Effect.as({}), Effect.orDie),
        }),
      })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Ask then stop" }), resume: false })

      requests.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-question", name: "question", input: {} }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]

      const run = yield* session.resume(sessionID).pipe(Effect.exit, Effect.forkChild)
      let pending = yield* questions.list()
      while (pending.length === 0) {
        yield* Effect.yieldNow
        pending = yield* questions.list()
      }
      yield* questions.reject(pending[0]!.id)
      const exit = yield* Fiber.join(run)

      expect(exit._tag).toBe("Success")
      expect(requests).toHaveLength(2)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Ask then stop" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-question",
              state: {
                status: "error",
                error: { type: "unknown", message: "Tool execution failed: The user dismissed this question" },
              },
            },
          ],
        },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )

  it.effect("awaits started local tools before surfacing provider stream failure", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Settle before failing" }), resume: false })
      const failure = providerUnavailable()
      toolExecutionGate = yield* Deferred.make<void>()
      responseStream = Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-before-failure", name: "echo", input: { text: "settle" } }),
        ]),
        Stream.fail(failure),
      )

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (executions.length === 0) yield* Effect.yieldNow
      yield* Effect.yieldNow
      yield* Deferred.succeed(toolExecutionGate, undefined)
      expect(yield* Fiber.join(run).pipe(Effect.flip)).toBe(failure)
      toolExecutionGate = undefined

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Settle before failing" },
        {
          type: "assistant",
          content: [
            { type: "tool", id: "call-before-failure", state: { status: "completed", structured: { text: "settle" } } },
          ],
        },
      ])
    }),
  )

  it.effect("durably fails blocked local tools when a provider turn is interrupted", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interrupt blocked tool" }), resume: false })
      executions.length = 0
      toolExecutionGate = yield* Deferred.make<void>()
      responseStream = Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-before-interrupt", name: "echo", input: { text: "blocked" } }),
        ]),
        Stream.never,
      )

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      while (executions.length === 0) yield* Effect.yieldNow
      yield* session.interrupt(sessionID)
      toolExecutionGate = undefined

      expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
      yield* session.interrupt(sessionID)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Interrupt blocked tool" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-before-interrupt",
              state: { status: "error", error: { type: "unknown", message: "Tool execution interrupted" } },
            },
          ],
        },
      ])

      yield* replaySessionProjection(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Interrupt blocked tool" },
        { type: "assistant", content: [{ type: "tool", id: "call-before-interrupt", state: { status: "error" } }] },
      ])
      requests.length = 0
      responseStream = undefined
      response = []
      yield* session.resume(sessionID)
      expect(requests[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
    }),
  )

  it.effect("interrupts a blocked provider turn without local tool execution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interrupt provider" }), resume: false })
      requests.length = 0
      response = []
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.interrupt(sessionID)
      const exit = yield* Fiber.await(run)
      streamGate = undefined
      streamStarted = undefined

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBeTrue()
      expect(requests).toHaveLength(1)
      yield* session.interrupt(sessionID)
    }),
  )

  it.effect("durably fails blocked local tools when interrupted while awaiting settlement", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Interrupt tool settlement" }), resume: false })
      executions.length = 0
      toolExecutionGate = yield* Deferred.make<void>()
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-await-interrupt", name: "echo", input: { text: "blocked" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ]

      const runner = yield* SessionRunner.Service
      const run = yield* runner.run({ sessionID, force: true }).pipe(Effect.forkChild)
      while (executions.length === 0) yield* Effect.yieldNow
      yield* Fiber.interrupt(run)
      toolExecutionGate = undefined

      expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Interrupt tool settlement" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-await-interrupt",
              state: { status: "error", error: { type: "unknown", message: "Tool execution interrupted" } },
            },
          ],
        },
      ])
    }),
  )

  it.effect("keeps tools on an agent's final turn and emits Claude's max-turn signal before recursion", () =>
    Effect.gen(function* () {
      yield* setup
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("build"), (agent) => {
          agent.steps = 2
        }),
      )
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Finish at the limit" }), resume: false })

      requests.length = 0
      executions.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-terminal", name: "echo", input: { text: "done" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-at-limit", name: "echo", input: { text: "at-limit" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(2)
      expect(requests[0]?.toolChoice).toBeUndefined()
      expect(requests[1]?.toolChoice).toBeUndefined()
      expect(requests[1]?.tools).not.toEqual([])
      expect(requests.flatMap((request) => request.messages).flatMap((message) => message.content)).not.toContainEqual({
        type: "text",
        text: expect.stringContaining("MAXIMUM STEPS REACHED"),
      })
      expect(executions).toEqual(["done", "at-limit"])
      expect(hookInputs).toHaveLength(0)
      const beforeReplay = yield* session.context(sessionID)
      expect(beforeReplay).toMatchObject([
        { type: "user", text: "Finish at the limit" },
        { type: "assistant", content: [{ type: "tool", id: "call-terminal", state: { status: "completed" } }] },
        { type: "assistant", content: [{ type: "tool", id: "call-at-limit", state: { status: "completed" } }] },
        {
          type: "synthetic",
          text: "",
          metadata: {
            modelVisible: false,
            maxTurnsReached: { maxTurns: 2, turnCount: 3 },
          },
        },
      ])

      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toEqual(beforeReplay)
    }),
  )

  it.effect("resets the configured step allowance when steering input promotes", () =>
    Effect.gen(function* () {
      yield* setup
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("build"), (agent) => {
          agent.steps = 2
        }),
      )
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Start work" }), resume: false })

      requests.length = 0
      executions.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-before-steer", name: "echo", input: { text: "before" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-after-steer", name: "echo", input: { text: "after" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ],
      ]
      streamGate = yield* Deferred.make<void>()
      streamStarted = yield* Deferred.make<void>()

      const run = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(streamStarted)
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Change direction" }) })
      yield* Deferred.succeed(streamGate, undefined)
      yield* Fiber.join(run)
      streamGate = undefined
      streamStarted = undefined

      expect(requests).toHaveLength(3)
      expect(requests[1]?.toolChoice).toBeUndefined()
      expect(requests[1]?.tools).not.toEqual([])
      expect(requests[2]?.toolChoice).toBeUndefined()
      expect(requests[2]?.tools).not.toEqual([])
      expect(executions).toEqual(["before", "after"])
      expect(
        (yield* session.context(sessionID)).filter(
          (message) => message.type === "synthetic" && message.metadata?.maxTurnsReached,
        ),
      ).toHaveLength(0)
    }),
  )

  it.effect("projects provider errors as terminal assistant step failures", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail durably" }), resume: false })

      requests.length = 0
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [LLMEvent.stepStart({ index: 0 }), LLMEvent.providerError({ message: "Provider unavailable" })]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail durably" },
        { type: "assistant", finish: "error", error: { type: "unknown", message: "Provider unavailable" } },
      ])
    }),
  )

  it.effect("explains that partial tool input was never executed after a provider error", () =>
    Effect.gen(function* () {
      yield* setup
      executions.length = 0
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Write in durable batches" }), resume: false })

      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-partial-patch", name: "apply_patch" }),
        LLMEvent.toolInputDelta({
          id: "call-partial-patch",
          name: "apply_patch",
          text: '{"patchText":"*** Begin Patch\\n*** Add File: first.txt\\n+partial',
        }),
        LLMEvent.providerError({ message: "upstream_stream_break: safe to retry" }),
      ]

      yield* session.resume(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Write in durable batches" },
        {
          type: "assistant",
          finish: "error",
          error: { message: "upstream_stream_break: safe to retry" },
          content: [
            {
              type: "tool",
              id: "call-partial-patch",
              state: {
                status: "error",
                error: {
                  message:
                    "Provider stream ended before this tool call completed. The tool was not executed and made no changes. Retry using smaller, independently verifiable batches.",
                },
              },
            },
          ],
        },
      ])
      expect(executions).toEqual([])
    }),
  )

  for (const status of ["completed", "running"] as const) {
    it.effect(`settles partial tool input after a thrown stream parsing error and preserves ${status} tools`, () =>
      Effect.gen(function* () {
        yield* setup
        executions.length = 0
        const session = yield* SessionV2.Service
        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Run one complete tool then receive broken input" }),
          resume: false,
        })
        const completed = yield* Deferred.make<void>()
        const failed = yield* Deferred.make<void>()
        if (status === "running") {
          toolExecutionGate = yield* Deferred.make<void>()
          toolExecutionsStarted = yield* Deferred.make<void>()
          toolExecutionsReady = 1
        }
        const events = yield* EventV2.Service
        const unsubscribe = yield* events.listen((event) =>
          Schema.is(SessionEvent.Tool.Success)(event) && event.data.sessionID === sessionID
            ? Deferred.succeed(completed, undefined).pipe(Effect.asVoid)
            : Schema.is(SessionEvent.Step.Failed)(event) && event.data.sessionID === sessionID
              ? Deferred.succeed(failed, undefined).pipe(Effect.asVoid)
              : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        responseStream = Stream.concat(
          Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.toolCall({ id: "call-complete-before-parse-error", name: "echo", input: { text: "once" } }),
          ]),
          Stream.fromEffect(Deferred.await(toolExecutionsStarted ?? completed)).pipe(
            Stream.flatMap(() =>
              Stream.concat(
                Stream.fromIterable([
                  LLMEvent.toolInputStart({ id: "call-broken-json", name: "echo" }),
                  LLMEvent.toolInputDelta({ id: "call-broken-json", name: "echo", text: '{"text":"partial' }),
                ]),
                Stream.fail(
                  new LLMError({
                    module: "ProviderShared",
                    method: "stream",
                    reason: new InvalidProviderOutputReason({
                      route: "openai-responses",
                      message: "Invalid JSON input for openai-responses tool call echo",
                      raw: '{"text":"partial',
                    }),
                  }),
                ),
              ),
            ),
          ),
        )

        const run = yield* session.resume(sessionID).pipe(Effect.exit, Effect.forkChild)
        if (status === "running") {
          yield* Deferred.await(failed)
          expect(activeToolExecutions).toBe(1)
          yield* Deferred.succeed(toolExecutionGate!, undefined)
        }
        expect(Exit.isFailure(yield* Fiber.join(run))).toBe(true)
        expect(executions).toEqual(["once"])
        const context = yield* session.context(sessionID)
        expect(context).toMatchObject([
          { type: "user" },
          {
            type: "assistant",
            finish: "error",
            error: { message: "Invalid JSON input for openai-responses tool call echo" },
            content: [
              { type: "tool", id: "call-complete-before-parse-error", state: { status: "completed" } },
              {
                type: "tool",
                id: "call-broken-json",
                state: { status: "error", error: { message: expect.stringContaining("not executed") } },
              },
            ],
          },
        ])
        yield* replaySessionProjection(sessionID)
        expect(yield* session.context(sessionID)).toEqual(context)
        response = fragmentFixture("text", "after-parser-error", ["Recovered"]).completeEvents
        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Continue without repeating the completed tool" }),
          resume: false,
        })
        yield* session.resume(sessionID)
        expect(executions).toEqual(["once"])
      }),
    )
  }

  it.effect("projects provider errors emitted before assistant step start", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail before step" }), resume: false })

      requests.length = 0
      response = [LLMEvent.providerError({ message: "Provider unavailable" })]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail before step" },
        { type: "assistant", finish: "error", error: { type: "unknown", message: "Provider unavailable" } },
      ])
    }),
  )

  it.effect("does not recover context overflow after durable assistant output", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail after output" }), resume: false })

      requests.length = 0
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "text-partial" }),
        LLMEvent.textDelta({ id: "text-partial", text: "Partial" }),
        LLMEvent.textEnd({ id: "text-partial" }),
        LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" }),
      ]
      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail after output" },
        {
          type: "assistant",
          finish: "error",
          error: { message: "prompt too long" },
          content: [{ type: "text", text: "Partial" }],
        },
      ])
    }),
  )

  it.effect("durably projects Anthropic image lowering failures without sending HTTP", () =>
    Effect.gen(function* () {
      yield* setup
      currentModel = deferredModel
      compileRequests = true
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Send oversized image",
          files: [
            {
              uri: "data:image/png;base64," + "A".repeat(AnthropicMessages.API_IMAGE_MAX_BASE64_SIZE + 4),
              mime: "image/png",
            },
          ],
        }),
        resume: false,
      })

      const failure = yield* session.resume(sessionID).pipe(Effect.flip)

      expect(failure).toBeInstanceOf(LLMError)
      if (!(failure instanceof LLMError)) return
      expect(failure.reason).toMatchObject({ _tag: "InvalidRequest" })
      expect(requests).toHaveLength(0)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Send oversized image" },
        {
          type: "assistant",
          finish: "error",
          error: { message: expect.stringContaining("Image base64 size") },
        },
      ])
    }),
  )

  it.effect("projects raw provider stream failures as terminal assistant step failures", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail raw stream durably" }), resume: false })
      const failure = providerUnavailable()
      responseStream = Stream.fail(failure)

      expect(yield* session.resume(sessionID).pipe(Effect.flip)).toBe(failure)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail raw stream durably" },
        { type: "assistant", finish: "error", error: { type: "unknown", message: "Provider unavailable" } },
      ])
    }),
  )

  it.effect("does not continue automatically after a provider error follows a local tool call", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Do not continue failed provider" }),
        resume: false,
      })

      requests.length = 0
      const executionCount = executions.length
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-before-provider-error", name: "echo", input: { text: "settled" } }),
        LLMEvent.providerError({ message: "Provider unavailable" }),
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(executions.slice(executionCount)).toEqual(["settled"])
    }),
  )

  it.effect("durably fails a hosted tool when its provider errors before returning a result", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail hosted tool durably" }), resume: false })

      requests.length = 0
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({
          id: "call-hosted-provider-error",
          name: "web_search",
          input: { query: "effect" },
          providerExecuted: true,
        }),
        LLMEvent.providerError({ message: "Provider unavailable" }),
      ]

      yield* session.resume(sessionID)

      expect(requests).toHaveLength(1)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail hosted tool durably" },
        {
          type: "assistant",
          content: [{ type: "tool", id: "call-hosted-provider-error", state: { status: "error" } }],
        },
      ])
    }),
  )

  it.effect("durably fails a hosted tool left unresolved at normal provider EOF", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Fail hosted tool at EOF" }), resume: false })
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({
          id: "call-hosted-eof",
          name: "web_search",
          input: { query: "effect" },
          providerExecuted: true,
        }),
      ]

      yield* session.resume(sessionID)
      yield* replaySessionProjection(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail hosted tool at EOF" },
        { type: "assistant", content: [{ type: "tool", id: "call-hosted-eof", state: { status: "error" } }] },
      ])
    }),
  )

  it.effect("durably fails a hosted tool left unresolved by a raw provider stream failure", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fail hosted tool on raw failure" }),
        resume: false,
      })
      const failure = providerUnavailable()
      responseStream = Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({
            id: "call-hosted-raw-failure",
            name: "web_search",
            input: { query: "effect" },
            providerExecuted: true,
          }),
        ]),
        Stream.fail(failure),
      )

      expect(yield* session.resume(sessionID).pipe(Effect.flip)).toBe(failure)
      yield* replaySessionProjection(sessionID)
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Fail hosted tool on raw failure" },
        {
          type: "assistant",
          finish: "error",
          error: { type: "unknown", message: "Provider unavailable" },
          content: [{ type: "tool", id: "call-hosted-raw-failure", state: { status: "error" } }],
        },
      ])
    }),
  )

  it.effect("keeps interleaved assistant text blocks separate", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Two blocks" }), resume: false })

      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "text-1" }),
        LLMEvent.textStart({ id: "text-2" }),
        LLMEvent.textDelta({ id: "text-1", text: "First" }),
        LLMEvent.textDelta({ id: "text-2", text: "Second" }),
        LLMEvent.textEnd({ id: "text-1" }),
        LLMEvent.textEnd({ id: "text-2" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      ]

      yield* session.resume(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Two blocks" },
        {
          type: "assistant",
          content: [
            { type: "text", id: "text-1", text: "First" },
            { type: "text", id: "text-2", text: "Second" },
          ],
        },
      ])
    }),
  )

  for (const kind of fragmentKinds) {
    it.effect(`broadcasts provider ${kind} deltas without storing projection rewrites`, () =>
      verifyEphemeralDeltas(kind),
    )

    it.effect(`durably closes partial ${kind} when the provider stream fails`, () => verifyPartialFlushOnFailure(kind))

    it.effect(`durably closes partial ${kind} when the provider stream is interrupted`, () =>
      verifyPartialFlushOnInterruption(kind),
    )
  }

  it.effect("rejects duplicate streamed text starts", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [LLMEvent.textStart({ id: "text-1" }), LLMEvent.textStart({ id: "text-1" })]

      expect(yield* session.resume(sessionID).pipe(Effect.catchDefect(Effect.succeed))).toBe(
        "Duplicate text start: text-1",
      )
    }),
  )

  it.effect("transitions streamed raw tool input to parsed called input", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Call provider tool" }), resume: false })

      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-parsed", name: "web_search" }),
        LLMEvent.toolInputDelta({ id: "call-parsed", name: "web_search", text: '{"query":"hello"}' }),
        LLMEvent.toolInputEnd({ id: "call-parsed", name: "web_search" }),
        LLMEvent.toolCall({ id: "call-parsed", name: "web_search", input: { query: "hello" }, providerExecuted: true }),
      ]

      yield* session.resume(sessionID)

      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Call provider tool" },
        {
          type: "assistant",
          content: [{ type: "tool", id: "call-parsed", state: { status: "error", input: { query: "hello" } } }],
        },
      ])
    }),
  )

  it.effect("rejects malformed streamed tool input ordering", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      responses = undefined
      streamGate = undefined
      streamStarted = undefined
      response = [LLMEvent.toolInputDelta({ id: "call-1", name: "read", text: "{}" })]

      expect(yield* session.resume(sessionID).pipe(Effect.catchDefect(Effect.succeed))).toBe(
        "Tool input delta before start: call-1",
      )
    }),
  )
})

it.effect("broadcasts compaction progress before completion without persisting partial summaries", () =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    response = fragmentFixture("text", "before-progress-compact", ["Earlier complete answer"]).completeEvents
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Preserve these requirements" }), resume: false })
    yield* session.resume(sessionID)
    const before = yield* session.context(sessionID)
    const events = yield* EventV2.Service
    const deltas: SessionEvent.Compaction.Delta[] = []
    const progress = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    const unsubscribe = yield* events.listen((event) => {
      if (!Schema.is(SessionEvent.Compaction.Delta)(event) || event.data.sessionID !== sessionID) return Effect.void
      deltas.push(event)
      return deltas.length === 2 ? Deferred.succeed(progress, undefined).pipe(Effect.asVoid) : Effect.void
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    const summary = fragmentFixture("text", "progress-summary", ["Complete ", "preserved context"])
    responseStream = Stream.concat(
      Stream.fromIterable(summary.partialEvents),
      Stream.fromEffect(Deferred.await(finish)).pipe(
        Stream.flatMap(() => Stream.fromIterable(summary.completeEvents.slice(summary.partialEvents.length))),
      ),
    )
    const compact = yield* session.compact({ sessionID }).pipe(Effect.forkChild)
    yield* Deferred.await(progress)
    expect(deltas.map((event) => event.data.text)).toEqual(["Complete ", "preserved context"])
    expect(new Set(deltas.map((event) => event.data.messageID)).size).toBe(1)
    expect(yield* session.context(sessionID)).toEqual(before)
    yield* Deferred.succeed(finish, undefined)
    yield* Fiber.join(compact)
    expect(yield* session.context(sessionID)).toMatchObject([
      { type: "compaction", summary: "Complete preserved context" },
    ])
    const database = yield* Database.Service
    expect(
      yield* database.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.type, EventV2.versionedType(SessionEvent.Compaction.Delta.type, 1)))
        .all()
        .pipe(Effect.orDie),
    ).toHaveLength(0)
  }),
)

for (const finish of [undefined, "length"] as const) {
  it.effect(
    `preserves active context when compaction ${finish ? "hits the output limit" : "ends without a finish"}`,
    () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* SessionV2.Service
        response = fragmentFixture("text", "before-incomplete-compact", ["Earlier complete answer"]).completeEvents
        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Preserve all original requirements" }),
          resume: false,
        })
        yield* session.resume(sessionID)
        const before = yield* session.context(sessionID)
        requests.length = 0
        response = [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "incomplete-summary" }),
          LLMEvent.textDelta({ id: "incomplete-summary", text: "## Objective\n- Partial" }),
          ...(finish ? [LLMEvent.finish({ reason: finish })] : []),
        ]
        const result = yield* session.compact({ sessionID }).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBeTrue()
        expect(requests).toHaveLength(1)
        const after = yield* session.context(sessionID)
        expect(after.filter((message) => !message.metadata?.compactionFailure)).toEqual(before)
        expect(after.filter((message) => message.metadata?.compactionFailure)).toMatchObject([
          { type: "synthetic", text: expect.stringContaining("Compaction did not produce a complete summary"),
            metadata: { modelVisible: false, displayRole: "assistant" } },
        ])
        const database = yield* Database.Service
        expect(yield* database.db.select().from(EventTable)
          .where(eq(EventTable.type, EventV2.versionedType(SessionEvent.Compaction.Failed.type, 1)))
          .all().pipe(Effect.orDie)).toHaveLength(1)
        yield* replaySessionProjection(sessionID)
        expect(yield* session.context(sessionID)).toEqual(after)
      }),
  )
}

it.effect("retains a committed summary and continues when post-compact cleanup fails", () =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    response = fragmentFixture("text", "before-cleanup-failure", ["Earlier complete answer"]).completeEvents
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Preserve the review assignment" }), resume: false })
    yield* session.resume(sessionID)
    runPostCompactHook = () => Effect.die(new Error("post-compact cleanup unavailable"))
    response = fragmentFixture("text", "cleanup-failure-summary", ["## Objective\n- Finish the review report"]).completeEvents
    yield* session.compact({ sessionID })
    const context = yield* session.context(sessionID)
    expect(context.filter((message) => message.type === "compaction")).toMatchObject([
      { summary: "## Objective\n- Finish the review report" },
    ])
    expect(context.filter((message) => message.metadata?.compactionFailure)).toMatchObject([
      {
        text: "Conversation compacted; cleanup failed: post-compact cleanup unavailable\nThe summary is saved. You can continue the conversation.",
        metadata: { compactionFailure: { committed: true } },
      },
    ])
    expect(new Set(context.map((message) => message.id)).size).toBe(context.length)
    yield* replaySessionProjection(sessionID)
    expect(yield* session.context(sessionID)).toEqual(context)
    requests.length = 0
    response = fragmentFixture("text", "after-cleanup-failure", ["Complete review report"]).completeEvents
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the review" }), resume: false })
    yield* session.resume(sessionID)
    expect(userTexts(requests[0]!).join("\n")).toContain("Finish the review report")
    expect(userTexts(requests[0]!).join("\n")).not.toContain("post-compact cleanup unavailable")
  }),
)

it.effect("does not auto compact a normal conversation when Grok's output limit equals its context", () =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    currentModel = Model.make({
      id: "grok-4.6",
      provider: "fake",
      route: OpenAIChat.route.with({ limits: { context: 500_000, output: 500_000 } }),
    })
    response = fragmentFixture("text", "grok-first", ["Earlier complete response"]).completeEvents
    yield* session.prompt({
      sessionID,
      prompt: Prompt.make({ text: "Keep these requirements ".repeat(200) }),
      resume: false,
    })
    yield* session.resume(sessionID)
    requests.length = 0
    response = fragmentFixture("text", "grok-second", ["Continue normally"]).completeEvents
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Continue the task" }), resume: false })
    yield* session.resume(sessionID)
    expect(requests.map((request) => request.querySource)).toEqual(["repl_main_thread"])
    expect((yield* session.context(sessionID)).some((message) => message.type === "compaction")).toBeFalse()
  }),
)

it.effect("preserves context after an incomplete summary and permits an explicit compaction retry", () =>
  Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    response = fragmentFixture("text", "before-fallback-compact", ["Earlier complete answer"]).completeEvents
    yield* session.prompt({
      sessionID,
      prompt: Prompt.make({ text: "Preserve all original requirements" }),
      resume: false,
    })
    yield* session.resume(sessionID)
    const runner = yield* SessionRunner.Service
    expect(yield* runner.contextRequest(sessionID)).toBeDefined()
    const before = yield* session.context(sessionID)
    requests.length = 0
    responses = [
      [LLMEvent.textDelta({ id: "incomplete-summary", text: "Partial" })],
      fragmentFixture("text", "complete-summary", ["Complete preserved context"]).completeEvents,
    ]
    expect(Exit.isFailure(yield* session.compact({ sessionID }).pipe(Effect.exit))).toBeTrue()
    expect(requests).toHaveLength(1)
    expect((yield* session.context(sessionID)).filter((message) => !message.metadata?.compactionFailure)).toEqual(before)
    yield* session.compact({ sessionID })
    expect(yield* runner.contextRequest(sessionID)).toBeUndefined()
    expect(requests).toHaveLength(2)
    expect(yield* session.context(sessionID)).toMatchObject([
      { type: "compaction", summary: "Complete preserved context" },
    ])
  }),
)

it.effect("continues a persistent goal through durable inputs and stops on completion", () => Effect.gen(function* () {
  yield* setup
  const session = yield* SessionV2.Service
  const goals = yield* SessionGoal.Service
  yield* goals.command(sessionID, { arguments: "Implement and verify the requested fix" })
  responseStreams = [
    Stream.fromIterable(fragmentFixture("text", "goal-first", ["Still working"]).completeEvents),
    Stream.fromEffect(goals.update(sessionID, "complete", "Verified the complete implementation")).pipe(
      Stream.flatMap(() => Stream.fromIterable(fragmentFixture("text", "goal-last", ["Done"]).completeEvents)),
    ),
  ]
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Begin goal" }), resume: false })
  yield* session.resume(sessionID)
  expect(requests.filter((request) => request.querySource === "repl_main_thread")).toHaveLength(2)
  const context = yield* session.context(sessionID)
  expect(context.filter((message) => message.type === "user")).toHaveLength(2)
  expect(context.some((message) => message.type === "user" && message.text.includes('<goal-steering type="continuation">'))).toBeTrue()
  expect((yield* goals.get(sessionID))?.status).toBe("complete")
}))

it.effect("goal yields to queued user input and does not continue after pause", () => Effect.gen(function* () {
  yield* setup
  const session = yield* SessionV2.Service
  const goals = yield* SessionGoal.Service
  yield* goals.command(sessionID, { arguments: "Keep working" })
  responseStreams = [
    Stream.fromIterable(fragmentFixture("text", "goal-user-first", ["First"]).completeEvents),
    Stream.fromEffect(goals.command(sessionID, { arguments: "pause" })).pipe(
      Stream.flatMap(() => Stream.fromIterable(fragmentFixture("text", "goal-user-second", ["Paused"]).completeEvents)),
    ),
  ]
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Begin" }), resume: false })
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "User correction takes priority" }), delivery: "queue", resume: false })
  yield* session.resume(sessionID)
  const users = (yield* session.context(sessionID)).filter((message) => message.type === "user")
  expect(users.map((message) => message.text)).toEqual(["Begin", "User correction takes priority"])
  expect(requests.filter((request) => request.querySource === "repl_main_thread")).toHaveLength(2)
  expect((yield* goals.get(sessionID))?.status).toBe("paused")
}))

it.effect("interrupting a goal does not enqueue another provider turn", () => Effect.gen(function* () {
  yield* setup
  const session = yield* SessionV2.Service
  const goals = yield* SessionGoal.Service
  yield* goals.command(sessionID, { arguments: "Keep working" })
  const started = yield* Deferred.make<void>()
  responseStream = Stream.concat(Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(Stream.drain), Stream.never)
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Begin" }), resume: false })
  const running = yield* session.resume(sessionID).pipe(Effect.forkChild)
  yield* Deferred.await(started)
  yield* session.interrupt(sessionID)
  yield* Fiber.await(running)
  expect(requests.filter((request) => request.querySource === "repl_main_thread")).toHaveLength(1)
  const database = yield* Database.Service
  expect(yield* SessionInput.hasPending(database.db, sessionID, "queue")).toBeFalse()
  expect((yield* goals.get(sessionID))?.status).toBe("paused")
}))

for (const testCase of [
  { label: "ordinary shell", security: false, classify: true },
  { label: "shell syntax review", security: true, classify: true },
  { label: "Monitor syntax review", security: true, tool: "Monitor", classify: true },
  { label: "manual mode", security: true, mode: "default", classify: false },
  { label: "Workflow launch confirmation", security: false, action: "workflow.start", classify: false },
  { label: "Static Workflow session", security: true, staticWorkflow: true, classify: false },
  { label: "Static Workflow control", security: true, tool: "coordinator_control", classify: false },
  { label: "explicit hook confirmation", security: true, hookAsk: true, classify: false },
  { label: "non-shell security confirmation", security: true, action: "external_directory", classify: false },
]) {
  it.effect(`V2 auto mode permission routing: ${testCase.label}`, () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const applicationTools = yield* ApplicationTools.Service
    const name = testCase.tool ?? "auto_permission_probe"
    const command = testCase.security ? "for item in one two; do printf '%s\\n' \"$item\"; done" : "bun test"
    yield* applicationTools.register({ [name]: Tool.make({
      description: "Exercise auto permission", input: Schema.Struct({ command: Schema.String }), output: Schema.String,
      execute: (input, context) => permissionService.assert({
        action: testCase.action ?? "bash", resources: [input.command], sessionID: context.sessionID,
        metadata: testCase.security ? { securityCheck: true, check: "ast-too-complex", reason: "Shell loop requires review" } : undefined,
        source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
      }).pipe(Effect.mapError(error => new Tool.Failure({ message: String(error) })), Effect.as(input.command)),
    }) })
    if (testCase.hookAsk) runPreToolHook = () => Effect.succeed({
      executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [], permissionDecision: "ask",
    })
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run the project tests and print the requested values" }), resume: false })
    yield* database.db.update(SessionTable).set({ metadata: {
      permissionMode: testCase.mode ?? "auto", ...(testCase.staticWorkflow ? { staticWorkflow: {} } : {}),
    } }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    generatedResponse = [
      LLMEvent.toolCall({ id: "classification", name: "classify_result", input: { thinking: "Requested action", shouldBlock: false, reason: "Safe project task" } }),
      LLMEvent.finish({ reason: "tool-calls" }),
    ]
    responses = [
      [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "auto-probe", name, input: { command } }), LLMEvent.finish({ reason: "tool-calls" })],
      fragmentFixture("text", "auto-complete", ["Task complete"]).completeEvents,
    ]
    yield* session.resume(sessionID)
    const checks = requests.filter((request) => request.querySource === "auto_mode")
    expect(checks).toHaveLength(testCase.classify ? 1 : 0)
    expect(permissionRequestDecisions).toEqual(testCase.classify ? [{ behavior: "allow", source: "classifier" }] : [])
    if (testCase.classify) expect(userTexts(checks[0]!).join("\n")).toContain(JSON.stringify({ [name]: { command } }))
  }))
}

for (const targetKind of ["two-dot-name", "outside-link", "inside-link"] as const) {
  it.effect(`memory extraction enforces the real write directory for ${targetKind}`, () => Effect.gen(function* () {
    yield* setup
    yield* registerMemoryWrite
    autoMemoryEnabled = true
    const temporary = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), tmp => Effect.promise(() => tmp[Symbol.asyncDispose]()))
    const session = yield* SessionV2.Service
    const runner = yield* SessionRunner.Service
    const filesystem = yield* FSUtil.Service
    const root = autoMemoryDirectory
    const destination = targetKind === "outside-link" ? path.join(temporary.path, "outside") : path.join(root, "inside")
    yield* filesystem.ensureDir(destination)
    yield* filesystem.ensureDir(root)
    if (targetKind !== "two-dot-name") yield* Effect.promise(() => fs.symlink(destination, path.join(root, "linked"), "junction"))
    const target = targetKind === "two-dot-name" ? path.join(root, "..notes.md") : path.join(root, "linked", "nested", "note.md")
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Save feedback" }), resume: false })
    responses = [
      fragmentFixture("text", "memory-boundary-main", ["Acknowledged"]).completeEvents,
      [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "memory-boundary-write", name: "write", input: { path: target, content: "Saved feedback" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
      fragmentFixture("text", "memory-boundary-final", ["Done"]).completeEvents,
    ]
    yield* session.resume(sessionID)
    yield* runner.drainMemoryExtraction()
    expect(yield* filesystem.exists(target)).toBe(targetKind !== "outside-link")
    if (targetKind === "outside-link") expect(JSON.stringify(requests.at(-1)?.messages)).toContain("are allowed")
    if (targetKind !== "outside-link") expect(yield* filesystem.readFileString(target)).toBe("Saved feedback")
  }))
}

for (const name of ["valueOf", "constructor", "toString"]) {
  it.effect(`per-prompt wildcard excludes inherited tool name ${name}`, () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const registry = yield* ToolRegistry.Service
    yield* registry.register({ [name]: Tool.make({
      description: "Special-name tool", input: Schema.Struct({}), output: Schema.String,
      execute: () => Effect.succeed("called"),
    }) })
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Disable base tools", tools: { "*": false } }), resume: false })
    response = fragmentFixture("text", "special-tool-disabled", ["Done"]).completeEvents
    yield* session.resume(sessionID)
    expect(requests[0]?.tools.map(tool => tool.name)).toEqual([])

    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Enable the named tool", tools: { "*": false, [name]: true } }), resume: false })
    response = fragmentFixture("text", "special-tool-enabled", ["Done"]).completeEvents
    yield* session.resume(sessionID)
    expect(requests.at(-1)?.tools.map(tool => tool.name)).toEqual([name])
  }))
}

for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const) {
  for (const streaming of [true, false]) {
    it.live(`${event} stop cancels ${streaming ? "streaming" : "finished"} provider turn without continuation`, () => Effect.gen(function* () {
      yield* setup
      executions.length = 0
      const session = yield* SessionV2.Service
      const runner = yield* SessionRunner.Service
      const registry = yield* ToolRegistry.Service
      yield* registry.register({ hook_failure: Tool.make({
        description: "Expected tool failure", input: Schema.Struct({}), output: Schema.String,
        execute: () => Effect.fail(new Tool.Failure({ message: "Expected failure" })),
      }) })
      const stopped = () => Effect.succeed({
        executions: [], blockingErrors: [], additionalContexts: [], preventContinuation: true, stopReason: "Hook requested stop",
      })
      if (event === "PreToolUse") runPreToolHook = stopped
      if (event === "PostToolUse") runPostToolHook = stopped
      if (event === "PostToolUseFailure") runPostToolFailureHook = stopped
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Observe hook stop" }), resume: false })
      responseStream = Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "hook-stopped", name: event === "PostToolUseFailure" ? "hook_failure" : "echo", input: { text: "first" } }),
        ]),
        streaming ? Stream.never : Stream.fromIterable([
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ]),
      )
      const result = yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread", onStop: () => "Do not restart after a hook stop" }).pipe(Effect.timeoutOption(2_000))
      expect(Option.getOrUndefined(result)?.reason).toBe("blocked")
      expect(requests).toHaveLength(1)
      expect(executions).toEqual(event === "PostToolUse" ? ["first"] : [])
      const calls = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content.filter(part => part.type === "tool") : [])
      expect(calls).toHaveLength(1)
      expect(calls.every(part => part.state.status === "completed" || part.state.status === "error")).toBeTrue()
    }))
  }
}

it.live("tool hook stop cancels a concurrent tool and preserves the stopping tool result", () => Effect.gen(function* () {
  yield* setup
  executions.length = 0
  const session = yield* SessionV2.Service
  const runner = yield* SessionRunner.Service
  const registry = yield* ToolRegistry.Service
  const started = yield* Deferred.make<void>()
  const cancelled = yield* Deferred.make<void>()
  yield* registry.register({ waiting_tool: Tool.make({
    description: "Wait until cancelled", input: Schema.Struct({}), output: Schema.String,
    execute: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Deferred.succeed(cancelled, undefined))),
  }) })
  runPostToolHook = () => Effect.succeed({ executions: [], blockingErrors: [], additionalContexts: [], preventContinuation: true, stopReason: "Stop parallel work" })
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Stop parallel work" }), resume: false })
  responseStream = Stream.concat(
    Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "waiting", name: "waiting_tool", input: {} })),
    Stream.fromEffect(Deferred.await(started)).pipe(Stream.flatMap(() => Stream.concat(
      Stream.make(LLMEvent.toolCall({ id: "stopping", name: "echo", input: { text: "completed" } })), Stream.never,
    ))),
  )
  const result = yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" }).pipe(Effect.timeoutOption(2_000))
  expect(Option.getOrUndefined(result)?.reason).toBe("blocked")
  expect(yield* Deferred.isDone(cancelled)).toBeTrue()
  expect(requests).toHaveLength(1)
  const calls = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content.filter(part => part.type === "tool") : [])
  expect(calls).toMatchObject([
    { id: "waiting", state: { status: "error" } },
    { id: "stopping", state: { status: "completed", structured: { text: "completed" } } },
  ])
}))

for (const failure of [false, true]) {
  it.live(`tool hook stop cancels a pending ${failure ? "failure" : "success"} hook without losing the settled result`, () => Effect.gen(function* () {
    yield* setup
    const session = yield* SessionV2.Service
    const runner = yield* SessionRunner.Service
    const registry = yield* ToolRegistry.Service
    const entered = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    yield* registry.register({ settled_tool: Tool.make({
      description: "Settle before a pending hook", input: Schema.Struct({}), output: Schema.String,
      execute: () => failure ? Effect.fail(new Tool.Failure({ message: "settled failure" })) : Effect.succeed("settled success"),
    }) })
    const hook = (input: Hook.PostToolUseInput | Hook.PostToolUseFailureInput) => input.toolUseID === "settled"
      ? Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(released)),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          Effect.as({ executions: [], blockingErrors: [], additionalContexts: [], preventContinuation: false }),
        )
      : Effect.succeed({ executions: [], blockingErrors: [], additionalContexts: [], preventContinuation: true })
    runPostToolHook = hook
    runPostToolFailureHook = hook
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Cancel a pending post-tool hook" }), resume: false })
    responseStream = Stream.concat(
      Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "settled", name: "settled_tool", input: {} })),
      Stream.fromEffect(Deferred.await(entered)).pipe(Stream.flatMap(() => Stream.make(
        LLMEvent.toolCall({ id: "stop", name: "echo", input: { text: "stop" } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ))),
    )
    const query = yield* runner.query({ sessionID, force: true, querySource: "repl_main_thread" }).pipe(Effect.forkChild)
    const cancellation = yield* Deferred.await(interrupted).pipe(Effect.timeoutOption(2_000))
    yield* Deferred.succeed(released, undefined)
    const result = yield* Fiber.join(query)
    expect(Option.isSome(cancellation)).toBeTrue()
    expect(result.reason).toBe("blocked")
    const calls = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content.filter(part => part.type === "tool") : [])
    expect(calls.find(part => part.id === "settled")?.state).toMatchObject(failure
      ? { status: "error", error: { message: "settled failure" } }
      : { status: "completed", structured: { value: "settled success" } })
    expect(requests).toHaveLength(1)
  }))
}

it.effect("registered GoalTool completes the real active goal and persists its report", () => Effect.gen(function* () {
  yield* setup
  const session = yield* SessionV2.Service
  const goals = yield* SessionGoal.Service
  yield* goals.command(sessionID, { arguments: "Verify the real goal tool" })
  responses = [
    [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "complete-goal", name: "GoalTool", input: { action: "update", status: "complete", reason: "Every requirement has been verified" } }), LLMEvent.finish({ reason: "tool-calls" })],
    fragmentFixture("text", "goal-done", ["Completed and verified"]).completeEvents,
  ]
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Complete the verified goal" }), resume: false })
  yield* session.resume(sessionID)
  expect((yield* goals.get(sessionID))?.status).toBe("complete")
  const calls = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content.filter(part => part.type === "tool") : [])
  expect(calls.some(part => part.name === "GoalTool" && part.state.status === "completed")).toBeTrue()
  expect(requests.filter(request => request.querySource === "repl_main_thread")).toHaveLength(2)
}))
