import { Workbench } from "@stodex-ai/schema/workbench"
import { extractTag, taskNotificationSummary } from "@stodex-ai/schema/task-notification-display"
import {
  LLM,
  LLMClient,
  LLMError,
  LLMEvent,
  type LLMRequest,
  Message,
  type Model,
  type QuerySource,
  SystemPart,
  ToolDefinition,
  ToolOutput,
  ToolResultPart,
  isContextOverflowFailure,
  type ProviderErrorEvent,
} from "@stodex-ai/llm"
import { SessionContext } from "@stodex-ai/schema/session-context"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"
import { permissionModeSystemPrompt } from "@stodex-ai/schema/permission-mode-prompt"
import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { and, asc, eq, gt } from "drizzle-orm"
import path from "node:path"
import { AgentV2 } from "../../agent"
import { BackgroundJob } from "../../background-job"
import { Config } from "../../config"
import { ConfigOutputStyle } from "../../config/output-style"
import { ClaudeInstructions } from "../../claude-instructions"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import { Watcher } from "../../filesystem/watcher"
import { FSUtil } from "../../fs-util"
import { Global } from "../../global"
import { InstructionContext } from "../../instruction-context"
import { Location } from "../../location"
import { LocationServiceMap } from "../../location-service-map"
import { AgentViewWorktree } from "../agent-view-worktree"
import { RevertHistory } from "../revert-history"
import { SessionCwd } from "../cwd"
import { AgentMemory } from "../../memory/agent"
import { MCPInstructions } from "../../mcp-instructions"
import { MCPTools } from "../../mcp-tools"
import { ModelV2 } from "../../model"
import { PermissionV2 } from "../../permission"
import { ProviderV2 } from "../../provider"
import { SystemContext } from "../../system-context/index"
import { SystemContextRegistry } from "../../system-context/registry"
import { SkillGuidance } from "../../skill/guidance"
import { SkillV2 } from "../../skill"
import { ReferenceGuidance } from "../../reference/guidance"
import { ToolRegistry } from "../../tool/registry"
import { Tool } from "../../tool/tool"
import { ToolOutputStore } from "../../tool-output-store"
import { SessionContextEpoch } from "../context-epoch"
import { SessionCompaction } from "../compaction"
import { SessionEvent } from "../event"
import { SessionHistory } from "../history"
import { SessionInput } from "../input"
import { SessionRecovery } from "../recovery"
import { SessionMessage } from "../message"
import { Prompt } from "../prompt"
import { SessionGoal } from "../goal"
import { SessionTodo } from "../todo"
import { measureCompactionInput } from "../compaction-usage"
import { TaskStore } from "../../task-store"
import { AutoMode } from "../../permission/auto-mode"
import { PlanModePrompt } from "../plan-mode-prompt"
import { SessionPlan } from "../plan"
import { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { SessionLiveMessage } from "../live-message"
import { SessionExecution } from "../execution"
import { SessionRunCoordinator } from "../run-coordinator"
import { SessionInputTable, SessionTable } from "../sql"
import {
  CompactionFailedError,
  TaskExecutionError,
  SummaryFailedError,
  type CacheSafeParams,
  type QueryParams,
  type QueryResult,
  type RunError,
  type TaskBudget,
  type RunTurn,
  type FallbackState,
  Service,
} from "./index"
import { SessionRunnerModel } from "./model"
import { ToolGuidance } from "./tool-guidance"
import { createLLMEventPublisher } from "./publish-llm-event"
import { toLLMMessages } from "./to-llm-message"
import { Snapshot } from "../../snapshot"
import { makeLocationNode, type LocationNode } from "../../effect/app-node"
import { llmClient } from "../../effect/app-node-platform"
import { ToolResultBudget } from "./tool-result-budget"
import { EventTable } from "../../event/sql"
import { Microcompact } from "./microcompact"
import { ComputerScreenshots } from "./computer-screenshots"
import { WorkspaceReads } from "./workspace-reads"
import { PairToolResults } from "./pair-tool-results"
import { DeferredTools } from "./deferred-tools"
import { AgentListing } from "./agent-listing"
import { AgentDefinition } from "../agent-definition"
import { readDynamicWorkflowSessionPermission } from "../../dynamic-workflow/permission"
import { MCPInstructionsDelta } from "./mcp-instructions-delta"
import { PromptCacheBreak } from "./prompt-cache-break"
import { MemoryMaintenance } from "./memory-maintenance"
import { ExperienceExtraction } from "./experience-extraction"
import { SessionMemoryMaintenance } from "./session-memory-maintenance"
import { AutoDreamMaintenance } from "./auto-dream-maintenance"
import { ReadState } from "../../tool/read-state"
import { Hook } from "../../hook"
import { SessionTranscript } from "../transcript"
import { SessionFork } from "../fork"
import type { OrdinaryTask } from "../ordinary-task"
import { SubagentPolicy } from "../subagent-policy"
import { SessionAgentTask } from "../agent-task"
import { AgentMessage } from "../agent-message"
import { TeamStore } from "../../team-store"
import type { TeamTask } from "../team-task"
import { TeamPlan } from "../team-plan"
import { ProjectCopy } from "../../project/copy"
import { TaskNotification } from "../task-notification"
import { SessionBackgroundTask } from "../background-task"
import { StructuredOutput } from "../structured-output"
import { NestedMemory } from "./nested-memory"
import { generateSessionTitle, isDefaultSessionTitle, isSessionTitlePrompt } from "./session-title"
import { SessionPlugin } from "../../plugin/session"
import type { DeepMutable } from "../../schema"

const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3
const MAX_OUTPUT_TOKENS_RECOVERY_PROMPT =
  "Output token limit hit. Resume directly — no apology, no recap of what you were doing. " +
  "Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces."
const PROMPT_HOOK_SYSTEM = `You are evaluating a hook in Claude Code.

Your response must be a JSON object matching one of the following schemas:
1. If the condition is met, return: {"ok": true}
2. If the condition is not met, return: {"ok": false, "reason": "Reason for why it is not met"}`
const PROMPT_HOOK_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const
const AGENT_HOOK_OUTPUT_TOOL = "StructuredOutput"
const AGENT_HOOK_MAX_TURNS = 50
const AGENT_HOOK_ENFORCEMENT = `You MUST call the ${AGENT_HOOK_OUTPUT_TOOL} tool to complete this request. Call this tool now.`
const AGENT_HOOK_DISALLOWED_TOOLS = new Set([
  "TaskOutput",
  "ExitPlanMode",
  "EnterPlanMode",
  "Agent",
  "Task",
  "task",
  "AskUserQuestion",
  "question",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "Workflow",
  "workflow",
])
const SUBAGENT_DISALLOWED_TOOLS = new Set([
  "Agent",
  "task",
  "Task",
  "TaskOutput",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "question",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "Workflow",
  "workflow",
])
const TEAM_MEMBER_DISALLOWED_TOOLS = new Set(
  [...SUBAGENT_DISALLOWED_TOOLS].filter(
    (name) => !["Task", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "ExitPlanMode"].includes(name),
  ),
)
const decodeHookResponse = Schema.decodeUnknownOption(Hook.Response)
const agentHookSystem = (transcriptPath: string) =>
  `You are verifying a stop condition in Claude Code. Your task is to verify that the agent completed the given plan. The conversation transcript is available at: ${transcriptPath}\nYou can read this file to analyze the conversation history if needed.

Use the available tools to inspect the codebase and verify the condition.
Use as few steps as possible - be efficient and direct.

When done, return your result using the ${AGENT_HOOK_OUTPUT_TOOL} tool with:
- ok: true if the condition is met
- ok: false with reason if the condition is not met`
const slash = (value: string) => value.replaceAll("\\", "/")

const contextRequestView = (
  request: LLMRequest,
  availableTools: ReadonlyArray<ToolDefinition>,
): SessionContext.Request => {
  const convertTool = (tool: ToolDefinition): SessionContext.Tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    deferLoading: tool.deferLoading,
    isMcp: tool.isMcp,
  })
  const names = new Set(availableTools.map((tool) => tool.name))
  return {
    model: {
      providerID: request.model.provider,
      modelID: request.model.id,
      context: request.model.defaults?.limits?.context ?? request.model.route.defaults.limits?.context ?? 0,
      output: request.model.defaults?.limits?.output ?? request.model.route.defaults.limits?.output ?? 0,
      input: request.model.defaults?.limits?.input ?? request.model.route.defaults.limits?.input,
      autoCompactTokens: request.model.defaults?.limits?.autoCompactTokens ?? request.model.route.defaults.limits?.autoCompactTokens,
    },
    system: request.system.map((part) => part.text),
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content.map((part): SessionContext.ContentPart => {
        if (part.type === "text" || part.type === "reasoning") return { type: part.type, text: part.text }
        if (part.type === "media")
          return {
            type: "media",
            mediaType: part.mediaType,
            dataLength: typeof part.data === "string" ? part.data.length : part.data.byteLength,
            filename: part.filename,
          }
        if (part.type === "tool-call") return { type: "tool-call", id: part.id, name: part.name, input: part.input }
        return {
          type: "tool-result",
          id: part.id,
          name: part.name,
          resultType: part.result.type,
          result: part.result.value,
        }
      }),
    })),
    tools: request.tools.map(convertTool),
    availableTools: [...availableTools, ...request.tools.filter((tool) => !names.has(tool.name))].map(convertTool),
  }
}

const isCapacityFailure = (failure: LLMError | ProviderErrorEvent | undefined) =>
  failure instanceof LLMError
    ? failure.reason._tag === "ProviderInternal" && failure.reason.status === 529
    : failure?.classification === "capacity"

const retryError = (error: LLMError): SessionEvent.RetryError => {
  const reason = error.reason
  const http = "http" in reason ? reason.http : undefined
  const statusCode = "status" in reason ? reason.status : http?.response?.status
  const metadata = {
    module: error.module,
    method: error.method,
    reason: reason._tag,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: String(error.retryAfterMs) }),
  }
  return {
    message: reason.message,
    statusCode,
    isRetryable: error.retryable,
    responseHeaders: http?.response?.headers,
    responseBody: http?.body,
    metadata,
  }
}

/**
 * Runs one durable coding-agent Session until it settles.
 *
 * Keep this as orchestration over smaller collaborators rather than rebuilding the legacy
 * `SessionPrompt` monolith. Implement the unchecked items in small reviewed slices:
 *
 * - Session ownership and controls
 *   - [x] Coordinate one local active drain per Session; explicit resumes join and prompt wakeups coalesce.
 *   - [ ] Replace local ownership with durable multi-node ownership when clustered.
 *   - [ ] Mark busy, retrying, idle, interrupted, or terminal-failure status durably.
 *   - [ ] Honor interruption and reject stale work after runtime attachment replacement.
 *   - [x] Honor optional agent step limits.
 *   - [ ] Bound provider retries and repeated identical tool calls.
 *
 * - Runtime context assembly
 *   - Track V1 runtime-context parity canonically in `specs/v2/session.md`.
 *
 * - One provider turn
 *   - [x] Translate every projected V2 Session message variant into canonical
 *     `@stodex-ai/llm` messages.
 *   - [x] Resolve policy-filtered built-in, MCP, plugin, and structured-output tool definitions.
 *   - [x] Stream exactly one `llm.stream(request)` provider turn.
 *   - [x] Persist assistant text and usage events incrementally as they arrive.
 *   - [ ] Persist snapshots and patches incrementally as they arrive; retry notices are durable.
 *   - [x] Persist reasoning, provider errors, and tool-call events incrementally as they arrive.
 *
 * - Tool settlement and continuation
 *   - [x] Durably record each tool call before side effects begin.
 *   - [x] Authorize and execute recorded local calls through a core-owned registry hook.
 *   - [x] Persist typed success, failure, and provider-executed tool outcomes.
 *   - [x] Start each recorded local call eagerly and await all settlements before continuation.
 *   - [ ] Add scoped runtime context, progress updates, attachment normalization,
 *     plugins, and cancellation settlement.
 *   - [x] Reload projected history and start the next explicit provider turn after local tool results.
 *   - [x] Continue for durable user steering accepted during an active provider turn.
 *   - [ ] Continue for compaction or another continuation condition when required.
 *
 * - Post-run maintenance
 *   - [ ] Settle final status and expose durable output events to replayable consumers.
 *   - [ ] Coalesce streamed deltas and add covering projected-history indexes.
 *   - [ ] Update title, summaries, compaction state, and cleanup in bounded background work.
 *
 * Use `llm.stream(request)` for each provider turn. Keep tool execution and continuation here.
 * Durable continuation recovery remains a separate future slice with an explicit retry policy.
 *
 * The current slice loads V2 history, translates it, resolves a model through a core service, and persists one
 * provider turn. Registry definitions are advertised, local tool calls are settled durably, and an
 * explicit loop starts the next provider turn after local settlement. Configured agent step limits bound the loop.
 */

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const layerScope = yield* Scope.Scope
    const events = yield* EventV2.Service
    const llm = yield* LLMClient.Service
    const agents = yield* AgentV2.Service
    const backgroundJobs = yield* BackgroundJob.Service
    const worktrees = yield* AgentViewWorktree.make
    const teams = yield* TeamStore.Service
    const tools = yield* ToolRegistry.Service
    const permissionService = yield* PermissionV2.Service
    const outputStore = yield* ToolOutputStore.Service
    const models = yield* SessionRunnerModel.Service
    const store = yield* SessionStore.Service
    const goals = yield* SessionGoal.Service
    const todos = yield* SessionTodo.Service
    const tasks = yield* TaskStore.Service
    const autoMode = AutoMode.make(llm)
    const recovery = yield* SessionRecovery.Service
    const location = yield* Location.Service
    const mcpInstructions = yield* MCPInstructions.Service
    const mcpTools = yield* MCPTools.Service
    const systemContext = yield* SystemContextRegistry.Service
    const skillGuidance = yield* SkillGuidance.Service
    const skills = yield* SkillV2.Service
    const referenceGuidance = yield* ReferenceGuidance.Service
    const config = yield* Config.Service
    const snapshots = yield* Snapshot.Service
    const hooks = yield* Hook.Service
    const watcher = yield* Watcher.Service
    const sessionPlugin = (yield* SessionPlugin.Service).at(location)
    const transcripts = yield* SessionTranscript.Service
    const database = yield* Database.Service
    const db = database.db
    const configEntries = yield* config.entries()
    const outputStyle = yield* ConfigOutputStyle.load({
      directory: location.project.directory,
      selected: ConfigOutputStyle.selected(configEntries),
    })
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const readState = yield* ReadState.Service
    const memoryExtractions = new Map<SessionSchema.ID, Set<Fiber.Fiber<void>>>()
    const maintenance = new Map<SessionSchema.ID, Set<Fiber.Fiber<void>>>()
    // Register before cancellation can cross this boundary; never lose ownership of a detached fork.
    const forkMaintenance =
      (sessionID: SessionSchema.ID, extraction = false) =>
      (operation: Effect.Effect<void>) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const pending = extraction ? memoryExtractions : maintenance
            const fibers = pending.get(sessionID) ?? new Set<Fiber.Fiber<void>>()
            pending.set(sessionID, fibers)
            const fiber = yield* restore(operation).pipe(Effect.forkIn(layerScope))
            fibers.add(fiber)
            fiber.addObserver(() => {
              fibers.delete(fiber)
              if (!fibers.size && pending.get(sessionID) === fibers) pending.delete(sessionID)
            })
          }),
        )
    const initializedSessions = new Set<SessionSchema.ID>()
    const titleInitializedSessions = new Set<SessionSchema.ID>()
    const titleEligibleSessions = new Set<SessionSchema.ID>()
    const titleGenerationSessions = new Set<SessionSchema.ID>()
    const titlePendingPrompts = new Map<SessionSchema.ID, string>()
    const instructionsLoadedSessions = new Set<SessionSchema.ID>()
    const instructionsLoadedReasons = new Map<SessionSchema.ID, "session_start" | "compact">()
    const experience = yield* ExperienceExtraction.Service
    const memoryMaintenance = MemoryMaintenance.make({
      experience,
      config,
      events,
      fs,
      global,
      location,
      agents,
      database,
      hooks,
      store,
    })
    const sessionMemoryMaintenance = SessionMemoryMaintenance.make({
      config,
      events,
      fs,
      global,
      location,
      agents,
      database,
      hooks,
      readState,
      store,
    })
    const compaction = SessionCompaction.make({
      events,
      hooks,
      llm,
      config: configEntries,
      sessionMemory: sessionMemoryMaintenance,
      revertScope: (sessionID) => database.db.select({ revert: SessionTable.revert }).from(SessionTable)
        .where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie, Effect.map((row) => RevertHistory.summaryScope(row?.revert))),
    })
    const autoDreamMaintenance = AutoDreamMaintenance.make({
      experience,
      config,
      events,
      fs,
      global,
      location,
      agents,
      database,
      hooks,
      store,
      transcripts,
      backgroundJobs,
    })
    const microcompactSettings = Microcompact.settings(configEntries)
    const publishHookExecution = Effect.fn("SessionRunner.publishHookExecution")(function* (
      sessionID: SessionSchema.ID,
      event: Hook.Event,
      execution: Hook.Execution,
    ) {
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: execution.systemMessage ?? "",
        metadata: {
          modelVisible: false,
          hook: {
            hookID: execution.hookID,
            hookName: execution.hookName,
            event,
            phase: "response",
            toolUseID: execution.toolUseID,
            command: execution.command,
            outcome: execution.outcome,
            stdout: execution.stdout,
            stderr: execution.stderr,
            exitCode: execution.exitCode,
            durationMs: execution.durationMs,
            statusMessage: execution.statusMessage,
            preventContinuation: execution.preventContinuation,
            stopReason: execution.stopReason,
            additionalContext: execution.additionalContext,
            initialUserMessage: execution.initialUserMessage,
            watchPaths: execution.watchPaths,
            backgrounded: execution.backgrounded,
            asyncRewake: execution.asyncRewake,
          },
        },
      })
    })
    const publishHookProgress = Effect.fn("SessionRunner.publishHookProgress")(function* (
      sessionID: SessionSchema.ID,
      event: Hook.Event,
      progress: Hook.HookProgress,
      toolUseID?: string,
    ) {
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: "",
        metadata: {
          modelVisible: false,
          hook: {
            event,
            command: progress.command,
            phase: "progress",
            toolUseID,
            statusMessage: progress.statusMessage,
          },
        },
      })
    })
    const publishHookVisible = Effect.fn("SessionRunner.publishHookVisible")(function* (
      sessionID: SessionSchema.ID,
      event: Hook.Event,
      text: string,
      metadata: Readonly<Record<string, unknown>>,
    ) {
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text,
        metadata: { modelVisible: true, hook: { event, ...metadata } },
      })
    })
    const getSession = Effect.fn("SessionRunner.getSession")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
      return session
    })

    const getContext = Effect.fn("SessionRunner.getContext")(function* (sessionID: SessionSchema.ID) {
      return yield* store.context(sessionID)
    })

    const initializeSession = Effect.fn("SessionRunner.initializeSession")(function* (
      sessionID: SessionSchema.ID,
      context: ReadonlyArray<SessionMessage.Message>,
    ) {
      if (initializedSessions.has(sessionID)) return
      const source = context.length === 0 ? ("startup" as const) : ("resume" as const)
      const session = yield* getSession(sessionID)
      yield* watcher.initialize({ sessionID, cwd: location.directory })
      const publishVisible = Effect.fnUntraced(function* (text: string, metadata: Record<string, unknown>) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          text,
          metadata: { modelVisible: true, hook: metadata },
        })
      })
      const publishAsync = (completion: Hook.AsyncCompletion) =>
        Effect.gen(function* () {
          yield* publishHookExecution(sessionID, "SessionStart", completion.execution)
          if (completion.execution.outcome === "success" && completion.execution.modelVisibleOutput)
            yield* publishVisible(
              `<system-reminder>\nSessionStart:${source} hook success: ${completion.execution.modelVisibleOutput}\n</system-reminder>`,
              { event: "SessionStart", source, outcome: completion.execution.outcome, async: true },
            )
          if (completion.execution.additionalContext)
            yield* publishVisible(
              `<system-reminder>\nSessionStart hook additional context: ${completion.execution.additionalContext}\n</system-reminder>`,
              { event: "SessionStart", source, additionalContext: true, async: true },
            )
          if (completion.execution.initialUserMessage)
            yield* publishVisible(completion.execution.initialUserMessage, {
              event: "SessionStart",
              source,
              initialUserMessage: true,
              async: true,
            })
        })
      const result = yield* hooks.sessionStart({
        sessionID,
        source,
        transcriptPath: yield* transcripts.path(sessionID),
        agentType: session.agent,
        model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
        onAsyncComplete: publishAsync,
      })
      if (result.watchPaths.length > 0)
        yield* watcher.initialize({ sessionID, cwd: location.directory, watchPaths: result.watchPaths })
      for (const execution of result.executions) {
        yield* publishHookExecution(sessionID, "SessionStart", execution)
        if (execution.outcome !== "success" || !execution.modelVisibleOutput) continue
        yield* publishVisible(
          `<system-reminder>\nSessionStart:${source} hook success: ${execution.modelVisibleOutput}\n</system-reminder>`,
          { event: "SessionStart", source, outcome: execution.outcome },
        )
      }
      if (result.additionalContexts.length > 0)
        yield* publishVisible(
          `<system-reminder>\nSessionStart hook additional context: ${result.additionalContexts.join("\n")}\n</system-reminder>`,
          { event: "SessionStart", source, additionalContext: true },
        )
      if (result.initialUserMessage)
        yield* publishVisible(result.initialUserMessage, { event: "SessionStart", source, initialUserMessage: true })
      initializedSessions.add(sessionID)
    })
    const replacementState = Effect.fn("SessionRunner.replacementState")(function* (
      sessionID: SessionSchema.ID,
      messages: ReadonlyArray<Message>,
      inheritedReplacements?: ReadonlyMap<string, string>,
      inheritedState?: ToolResultBudget.ContentReplacementState,
    ) {
      const rows = yield* db
        .select({ data: EventTable.data })
        .from(EventTable)
        .where(
          and(
            eq(EventTable.aggregate_id, sessionID),
            eq(EventTable.type, EventV2.versionedType("session.next.content.replacement", 1)),
          ),
        )
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie)
      const records = rows.flatMap((row) =>
        row.data.toolUseID !== undefined && row.data.replacement !== undefined
          ? [
              {
                kind: "tool-result" as const,
                toolUseId: String(row.data.toolUseID),
                replacement: String(row.data.replacement),
              },
            ]
          : [],
      )
      const state = ToolResultBudget.reconstruct(messages, records, inheritedReplacements)
      if (!inheritedState) return state
      return {
        seenIds: new Set([...inheritedState.seenIds, ...state.seenIds]),
        replacements: new Map([...inheritedState.replacements, ...state.replacements]),
      }
    })
    const failInterruptedTools = Effect.fn("SessionRunner.failInterruptedTools")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* getContext(sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "pending" && tool.state.status !== "running")) continue
          yield* events.publish(SessionEvent.Tool.Failed, {
            sessionID,
            timestamp: yield* DateTime.now,
            assistantMessageID: message.id,
            callID: tool.id,
            error: { type: "unknown", message: "Tool execution interrupted" },
            provider: {
              executed: tool.provider?.executed === true,
              ...(tool.provider?.metadata === undefined ? {} : { metadata: tool.provider.metadata }),
            },
          })
        }
      }
    })

    const awaitToolFibers = (fibers: FiberSet.FiberSet<void, ToolOutputStore.Error>) =>
      Effect.raceFirst(FiberSet.join(fibers), FiberSet.awaitEmpty(fibers))

    type TurnTransition =
      // Automatic compaction completed; rebuild the request from compacted history.
      | { readonly _tag: "ContinueAfterCompaction"; readonly step: number; readonly taskBudget?: TaskBudget }
      // Overflow compaction completed; rebuild once through the path without overflow recovery.
      | { readonly _tag: "ContinueAfterOverflowCompaction"; readonly step: number; readonly taskBudget?: TaskBudget }
      // Claude fallback switched the model; replay the same provider turn from durable history.
      | {
          readonly _tag: "ContinueAfterFallback"
          readonly step: number
          readonly messageID?: SessionMessage.ID
          readonly fallbackModel: NonNullable<QueryParams["fallbackModel"]>
          readonly model: Model
        }

    class TurnTransitionError extends Error {
      constructor(readonly transition: TurnTransition) {
        super()
      }
    }

    const continueAfterCompaction = (step: number, taskBudget?: TaskBudget) =>
      new TurnTransitionError({ _tag: "ContinueAfterCompaction", step, taskBudget })
    const continueAfterOverflowCompaction = (step: number, taskBudget?: TaskBudget) =>
      new TurnTransitionError({ _tag: "ContinueAfterOverflowCompaction", step, taskBudget })
    const continueAfterFallback = (
      step: number,
      fallbackModel: NonNullable<QueryParams["fallbackModel"]>,
      model: Model,
      messageID: SessionMessage.ID | undefined,
    ) => new TurnTransitionError({ _tag: "ContinueAfterFallback", step, fallbackModel, model, messageID })

    const taskBudgetAfterCompaction = (
      entries: ReadonlyArray<{ readonly message: SessionMessage.Message }>,
      taskBudget: TaskBudget | undefined,
    ) => {
      if (taskBudget === undefined) return undefined
      const assistant = entries.findLast((entry) => entry.message.type === "assistant")?.message
      if (!assistant || assistant.type !== "assistant" || assistant.tokens === undefined) return taskBudget
      const contextTokens = assistant.tokens.input + assistant.tokens.output + assistant.tokens.reasoning
      return {
        ...taskBudget,
        remaining: Math.max(0, (taskBudget.remaining ?? taskBudget.total) - contextTokens),
      }
    }

    const applyFallback = Effect.fn("SessionRunner.applyFallback")(function* (
      sessionID: SessionSchema.ID,
      transition: Extract<TurnTransition, { readonly _tag: "ContinueAfterFallback" }>,
      cacheSafeParams: CacheSafeParams | undefined,
      fallbackState: FallbackState,
    ) {
      if (transition.messageID !== undefined)
        yield* events.publish(SessionEvent.MessageRemoved, {
          sessionID,
          timestamp: yield* DateTime.now,
          messageID: transition.messageID,
        })
      const session = yield* getSession(sessionID)
      const cached = cacheSafeParams ?? latestCacheSafeParams.get(sessionID)
      yield* events.publish(
        SessionEvent.ModelSwitched,
        {
          sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          model: transition.fallbackModel,
        },
        {
          metadata: {
            reason: "capacity",
            fallbackFrom:
              session.model ??
              (cached
                ? {
                    providerID: String(cached.toolUseContext.model.provider),
                    id: String(cached.toolUseContext.model.id),
                  }
                : undefined),
          },
        },
      )
      fallbackState.used = true
      fallbackState.consecutiveCapacityFailures = 0
      if (!cached) return undefined
      const updated = {
        ...cached,
        toolUseContext: { ...cached.toolUseContext, model: transition.model },
        forkContextMessages: cached.forkContextMessages.map((message) =>
          message.role === "assistant" || message.role === "tool"
            ? Message.make({
                ...message,
                content: message.content.map((part) =>
                  "providerMetadata" in part ? { ...part, providerMetadata: undefined } : part,
                ),
              })
            : message,
        ),
      }
      latestCacheSafeParams.set(sessionID, updated)
      return cacheSafeParams === undefined ? undefined : updated
    })

    const loadSystemContext = (agent: AgentV2.Selection, permissions: PermissionV2.Ruleset) =>
      Effect.all([systemContext.load(), skillGuidance.load(agent, permissions), referenceGuidance.load()], {
        concurrency: "unbounded",
      }).pipe(Effect.map(SystemContext.combine))

    const fireInstructionsLoaded = Effect.fn("SessionRunner.fireInstructionsLoaded")(function* (
      sessionID: SessionSchema.ID,
    ) {
      if (instructionsLoadedSessions.has(sessionID)) return
      if (!hooks.instructionsLoaded || hooks.hasInstructionsLoaded?.(sessionID) === false) return
      const resolved = yield* InstructionContext.resolvePaths({ fs, config, global, location })
      if (!Array.isArray(resolved.claude)) return
      instructionsLoadedSessions.add(sessionID)
      const loadReason = instructionsLoadedReasons.get(sessionID) ?? "session_start"
      instructionsLoadedReasons.delete(sessionID)
      yield* Effect.forEach(
        resolved.claude,
        (file) =>
          hooks.instructionsLoaded?.({
            sessionID,
            filePath: String(file.path),
            memoryType: file.scope,
            loadReason: file.parent === undefined ? loadReason : "include",
            globs: file.globs,
            parentFilePath: file.parent === undefined ? undefined : String(file.parent),
          }) ?? Effect.void,
        { concurrency: "unbounded", discard: true },
      )
    })

    const latestCacheSafeParams = new Map<SessionSchema.ID, CacheSafeParams>()
    const latestContextRequests = new Map<SessionSchema.ID, SessionContext.Request>()
    const agentSources = Effect.gen(function* () {
      const authority = yield* Effect.serviceOption(PermissionV2.TaskAuthority)
      const configured = yield* Effect.serviceOption(AgentSources)
      return {
        agents: Option.getOrUndefined(authority)?.agents ?? Option.getOrUndefined(configured)?.agents ?? agents,
        skills: Option.getOrUndefined(authority)?.skills ?? Option.getOrUndefined(configured)?.skills ?? skills,
        permissions:
          Option.getOrUndefined(authority)?.permissions ??
          Option.getOrUndefined(configured)?.permissions ??
          permissionService,
        hooks: Option.getOrUndefined(configured)?.hooks ?? hooks,
      }
    })
    const selectAgent: AgentV2.Interface["select"] = (id) =>
      agentSources.pipe(Effect.flatMap((source) => source.agents.select(id)))

    const prepareCacheSafeParams = Effect.fn("SessionRunner.prepareCacheSafeParams")(function* (
      sessionID: SessionSchema.ID,
      observed?: {
        readonly session: SessionSchema.Info
        readonly agent: AgentV2.Selection
        readonly permissions: PermissionV2.Ruleset
        readonly initialized: { readonly baseline: string; readonly baselineSeq: number } | undefined
        readonly forkTranscript: SessionStore.ForkTranscript | undefined
      },
      modelOverride?: ModelV2.Ref,
    ) {
      const session = observed ? observed.session : yield* getSession(sessionID)
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* Effect.interrupt
      const forkTranscript = observed ? observed.forkTranscript : yield* store.forkTranscript(session.id)
      // Fresh children keep their identity and allowed directories, not the parent's prompt or request cache.
      const inherited = forkTranscript?.contextMode === "fresh" ? undefined : forkTranscript
      const additionalDirectoryContext =
        (yield* SessionInput.latestAdditionalDirectoryContext(db, session.id)) ??
        forkTranscript?.additionalDirectoryContext
      const agent = observed ? observed.agent : yield* selectAgent(forkTranscript?.agent ?? session.agent)
      const ordinaryTask = yield* SessionAgentTask.latest(db, session.id)
      const workflow = session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined
      const dynamic = session.metadata?.dynamicWorkflow
      const canvas = typeof dynamic === "object" && dynamic !== null && "canvas" in dynamic && dynamic.canvas === true
      const ensured = !workflow &&
        !session.parentID &&
        session.metadata?.interactive === true &&
        SubagentPolicy.resolve(true).teamsEnabled
        ? yield* teams
          .ensureSession({
            sessionID: session.id,
            agent: agent.id,
            model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
            cwd: session.location.directory,
          })
          .pipe(Effect.mapError((error) => new TaskExecutionError({ message: String(error) })))
        : undefined
      // ensureSession has already resolved membership under the session and team locks.
      const team = ensured?.info.members.some((member) => member.sessionID === session.id)
        ? ensured.info
        : yield* teams.findBySession(session.id)
      const teamMember = team !== undefined && team.leadSessionID !== session.id &&
        session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
      const ordinary =
        (ordinaryTask !== undefined || !session.parentID) &&
        session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined &&
        (!team || team.leadSessionID === session.id)
      const lineage = ordinary ? yield* SessionAgentTask.lineage(db, session.id).pipe(Effect.orDie) : undefined
      const root = teamMember
        ? yield* store.get(SessionSchema.ID.make(team!.leadSessionID))
        : lineage && lineage.rootID !== session.id ? yield* store.get(lineage.rootID) : session
      const subagentPolicy = SubagentPolicy.resolve(root?.metadata?.interactive === true)
      const permissions = observed
        ? observed.permissions
        : PermissionV2.merge(agent.info?.permissions ?? [], yield* store.permissions(session.id))
      const initialized = observed
        ? observed.initialized
        : yield* SessionContextEpoch.initialize(db, loadSystemContext(agent, permissions), session.id)
      const system =
        initialized ??
        (yield* SessionContextEpoch.prepare(db, events, loadSystemContext(agent, permissions), session.id))
      yield* fireInstructionsLoaded(session.id).pipe(Effect.catch(() => Effect.void), Effect.forkIn(layerScope))
      const model = yield* models.resolve(
        modelOverride
          ? {
              ...session,
              model: {
                providerID: modelOverride.providerID,
                id: ModelV2.ID.make(modelOverride.id),
                variant: modelOverride.variant,
              },
            }
          : session,
        agent,
      )
      const entries = yield* SessionHistory.entriesForRunner(db, session.id, system.baselineSeq)
      const agentMcp =
        !workflow && mcpTools.prepare && (session.parentID || agent.info?.mcpServers?.length)
          ? yield* mcpTools.prepare({
              sessionID: session.id,
              parentID: session.parentID,
              definition: forkTranscript?.contextMode === "fork" ? undefined : agent.info,
              interactive: subagentPolicy.interactive,
            })
          : undefined
      // Planning teammates need Write to produce the one plan file. The live
      // permission boundary enforces that exception before any mutation.
      const registeredTools = yield* tools.materializeForSession(
        session.id,
        TeamPlan.active(session.id, session.metadata)
          ? permissions.filter((rule) => rule.origin !== "mode")
          : permissions,
      )
      const canvasPermission = canvas ? readDynamicWorkflowSessionPermission(session.metadata) : undefined
      const nodeTools = canvasPermission?.allowedTools
      const scopedDefinitionTools = workflow
        ? ToolRegistry.without(nodeTools ? AgentDefinition.tools(registeredTools, agent.info) : registeredTools, new Set([
            "EnterWorktree", "ExitWorktree",
            ...(nodeTools ? registeredTools.definitions.filter(tool => (canvasPermission?.filmDelivery && !tool.isMcp) || !nodeTools.some(name =>
              name.toLowerCase() === tool.name.toLowerCase())).map(tool => tool.name) : []),
          ]))
        : AgentDefinition.tools(registeredTools, agent.info, teamMember)
      const availableTools =
        workflow || AgentV2.subagentModelForced()
          ? {
              ...scopedDefinitionTools,
              definitions: scopedDefinitionTools.definitions.map((tool) =>
                ["Task", "task", "Agent"].includes(tool.name)
                  ? new ToolDefinition({
                      ...tool,
                      inputSchema: {
                        ...tool.inputSchema,
                        properties:
                          tool.inputSchema.properties &&
                          Object.fromEntries(
                            Object.entries(tool.inputSchema.properties).filter(([name]) => name !== "model"),
                          ),
                      },
                    })
                  : tool,
              ),
            }
          : scopedDefinitionTools
      // Legacy Workflow adapters keep their tool boundary; ordinary agents use named delegation.
      const materializedTools = workflow ? availableTools : ToolRegistry.without(availableTools, new Set(["TeamCreate", "TeamDelete"]))
      const scopedTools = forkTranscript?.toolNames
        ? ToolRegistry.without(
            materializedTools,
            new Set(
              materializedTools.definitions
            .filter(
                  (tool) =>
                    !forkTranscript.toolNames!.includes(tool.name) &&
                    !(forkTranscript.contextMode === "fresh" && agentMcp?.additionalTools.includes(tool.name)),
                )
                .map((tool) => tool.name),
            ),
          )
        : materializedTools
      // Preserve the Fork's original definitions across resume/compaction while
      // intersecting with tools still permitted by its live execution boundary.
      const inheritedTools = forkTranscript?.contextMode === "fork" && forkTranscript.toolDefinitions
        ? { ...scopedTools, definitions: forkTranscript.toolDefinitions.filter((tool) => scopedTools.definitions.some((current) => current.name === tool.name)) }
        : scopedTools
      const toolMaterialization = ordinary
        ? SubagentPolicy.tools(inheritedTools, {
            policy: subagentPolicy, depth: lineage!.depth, child: !!ordinaryTask && forkTranscript?.contextMode !== "fork",
            fork: forkTranscript?.contextMode === "fork" && forkTranscript.toolDefinitions !== undefined,
            background: forkTranscript?.background === true,
            plan: session.metadata?.permissionMode === "plan",
          })
        : forkTranscript?.contextMode !== "fork" && forkTranscript?.querySource?.startsWith("agent:")
          ? ToolRegistry.without(materializedTools, teamMember ? TEAM_MEMBER_DISALLOWED_TOOLS : SUBAGENT_DISALLOWED_TOOLS)
          : materializedTools
      if (ordinaryTask && !toolMaterialization.definitions.length)
        return yield* new TaskExecutionError({ message: "Agent would be spawned with zero tools after applying its tool restrictions." })
      const runtimeOptions = SessionRunnerModel.runtimeOptions(model)
      // Task dispatch records the resolved thinking mode even with fresh
      // history. Only canvas, team and context forks also inherit effort.
      const inheritOptions = !session.model?.variant ||
        (session.model.variant === "default" && (canvas || ordinaryTask || forkTranscript?.contextMode === "fork"))
      const inheritedOptions = inheritOptions ? forkTranscript?.runtimeOptions : undefined
      const messages = toLLMMessages(
        entries.map((entry) => entry.message),
        model,
      )
      const inheritedMessages = entries.some((entry) => entry.message.type === "compaction")
        ? []
        : (inherited?.messages ?? [])
      const additionalSkills = additionalDirectoryContext?.additionalDirectories.length
        ? yield* skills.listAdditional(additionalDirectoryContext.additionalDirectories)
        : []
      const discoveredAdditionalInstructions = additionalDirectoryContext?.additionalDirectoryInstructions
        ? yield* ClaudeInstructions.discoverAdditional({
            fs,
            config,
            global,
            location,
            entries: configEntries,
            directories: additionalDirectoryContext.additionalDirectories,
          })
        : []
      const inheritedSystemContext =
        inherited?.systemContext ?? (system.baseline.length > 0 ? { baseline: system.baseline } : {})
      const additionalSystemContext = Object.fromEntries(
        Object.entries(inheritedSystemContext).filter(
          ([key]) => key !== "core/claude-add-dir-instructions" && key !== "core/claude-add-dir-skills" && key !== "core/agent-memory",
        ),
      )
      if (agentMcp?.notices.length) additionalSystemContext["core/agent-mcp"] = agentMcp.notices.join("\n")
      // Agent forks inherit the parent request cache, but scoped memory belongs to the selected agent.
      const agentMemory = yield* SystemContext.initialize(yield* AgentMemory.load({ agent, config, fs, global, location }))
      if (agentMemory.baseline) additionalSystemContext["core/agent-memory"] = agentMemory.baseline
      if (Array.isArray(discoveredAdditionalInstructions) && discoveredAdditionalInstructions.length > 0)
        additionalSystemContext["core/claude-add-dir-instructions"] = ClaudeInstructions.render(
          discoveredAdditionalInstructions,
        )
      if (additionalSkills.length > 0 && agent.info && ToolRegistry.isVisible("skill", permissions)) {
        const available = new Map((yield* skills.list()).map((skill) => [skill.name, skill]))
        for (const skill of additionalSkills) available.set(skill.name, skill)
        additionalSystemContext["core/claude-add-dir-skills"] = SkillGuidance.renderOverride(
          Array.from(available.values()),
        )
      }
      if (!workflow && !teamMember && agent.info?.skills?.length && forkTranscript?.contextMode !== "fork") {
        const source = yield* agentSources
        const available = new Map(
          [
            ...(yield* source.skills.list()),
            ...(additionalDirectoryContext?.additionalDirectories.length
              ? yield* source.skills.listAdditional(additionalDirectoryContext.additionalDirectories)
              : []),
          ].map((skill) => [skill.name, skill]),
        )
        const requested = agent.info.skills.map((name) => {
          const skill = available.get(name)
          return skill
            ? `<preloaded-skill name=${JSON.stringify(name)} path=${JSON.stringify(skill.location)}>\n${skill.content}\n</preloaded-skill>`
            : `Configured skill ${JSON.stringify(name)} is unavailable. Do not assume its instructions.`
        })
        additionalSystemContext["core/agent-skills"] = requested.join("\n\n")
      }
      const systemPrompt = inherited?.systemPrompt.filter((part) => !AgentMemory.isPrompt(part.text)) ?? [
        ...(teamMember ? models.baseInstructions(model).map(SystemPart.make) : []),
        ...(agent.info?.system
          ? [SystemPart.make(agent.info.system)]
          : teamMember
            ? []
            : models.baseInstructions(model).map(SystemPart.make)),
        ...(forkTranscript?.contextMode !== "fresh" && ConfigOutputStyle.systemPrompt(outputStyle)
            ? [SystemPart.make(ConfigOutputStyle.systemPrompt(outputStyle)!)]
            : []),
      ]
      const roster = forkTranscript?.querySource.startsWith("agent:") &&
        toolMaterialization.definitions.some((definition) => definition.name === "SendMessage") &&
        ordinaryTask
        ? latestCacheSafeParams.get(session.id)?.userContext["agent-roster"] ??
          (yield* AgentMessage.roster(db, session.id).pipe(Effect.map((names) =>
            names ? `Agents in this conversation (SendMessage recipients):\n${names}` : "")))
        : undefined
      const cacheSafeParams: CacheSafeParams = {
        useExactTools: forkTranscript?.useExactTools,
        systemPrompt,
        userContext: {
          ...inherited?.userContext,
          ...(roster === undefined ? {} : { "agent-roster": roster }),
        },
        systemContext: additionalSystemContext,
        additionalDirectoryContext,
        toolUseContext: {
          agent: agent.id,
          model,
          toolMaterialization,
          subagentPolicy: ordinary ? subagentPolicy : undefined,
          thinking: inheritedOptions ? inheritedOptions.thinking : runtimeOptions.thinking,
          effort: inheritedOptions && (canvas || teamMember || inherited) ? inheritedOptions.effort : runtimeOptions.effort,
          promptCacheKey:
            inherited?.promptCacheKey ??
            (/^ses_[0-9a-f]{64}$/.test(session.id) ? session.id.slice(4) : session.id),
          contentReplacementState:
            latestCacheSafeParams.get(session.id)?.toolUseContext.contentReplacementState ??
            (inherited?.contentReplacementState === null
              ? undefined
              : inherited?.contentReplacementState
                ? yield* replacementState(session.id, messages, undefined, {
                    seenIds: new Set(inherited.contentReplacementState.seenIds),
                    replacements: new Map(
                      inherited.contentReplacementState.replacements.map((record) => [record.toolUseID, record.replacement]),
                    ),
                  })
                : yield* replacementState(
                    session.id,
                    [...inheritedMessages, ...messages],
                    inherited
                      ? new Map(inherited.contentReplacements.map((record) => [record.toolUseID, record.replacement]))
                      : undefined,
                  )),
        },
        forkContextMessages: [...inheritedMessages, ...messages],
      }
      return { session, agent, permissions, entries, inheritedMessages, cacheSafeParams, team }
    })

    const refreshCacheSafeParams = Effect.fn("SessionRunner.refreshCacheSafeParams")(function* (
      sessionID: SessionSchema.ID,
      prefix: ReadonlyArray<Message>,
    ) {
      const cached = latestCacheSafeParams.get(sessionID)
      if (!cached) return
      latestCacheSafeParams.set(sessionID, {
        ...cached,
        forkContextMessages: [...prefix, ...toLLMMessages(yield* getContext(sessionID), cached.toolUseContext.model)],
      })
    })

    const runTurnAttempt = Effect.fn("SessionRunner.runTurn")(function* (
      sessionID: SessionSchema.ID,
      promotion: SessionInput.Delivery | undefined,
      step: number,
      querySource: QuerySource,
      maxOutputTokensOverride: number | undefined,
      taskBudget: QueryParams["taskBudget"],
      skipCacheWrite: boolean | undefined,
      inheritedCacheSafeParams: CacheSafeParams | undefined,
      canUseTool: QueryParams["canUseTool"],
      fallbackModel: QueryParams["fallbackModel"],
      fallbackState: FallbackState,
      recoverOverflow?: typeof compaction.compactAfterOverflow,
      manualCompact?: {
        readonly requestID?: string
        readonly customInstructions?: string
        readonly model?: ModelV2.Ref
        readonly reason?: "auto" | "manual"
      },
    ) {
      const latency = { started: performance.now(), provider: 0, firstEvent: false, firstText: false }
      const source = yield* agentSources
      const hooks = source.hooks
      const toolFibers = yield* FiberSet.make<void, ToolOutputStore.Error>()
      const execution = yield* Effect.serviceOption(SessionExecution.Service)
      const interruptSession = execution._tag === "Some" ? execution.value.interrupt : undefined
      const observedSession = yield* getSession(sessionID)
      const turnGoal = querySource === "repl_main_thread" && !observedSession.parentID ? yield* goals.get(sessionID) : null
      if (
        observedSession.location.directory !== location.directory ||
        observedSession.location.workspaceID !== location.workspaceID
      )
        return yield* Effect.interrupt
      const forkTranscript = yield* store.forkTranscript(observedSession.id)
      const observedAgent = yield* selectAgent(forkTranscript?.agent ?? observedSession.agent)
      const observedPermissions = PermissionV2.merge(
        observedAgent.info?.permissions ?? [],
        yield* store.permissions(observedSession.id),
      )
      const initialized = yield* SessionContextEpoch.initialize(
        db,
        loadSystemContext(observedAgent, observedPermissions),
        observedSession.id,
      )
      if (!observedSession.parentID) yield* Effect.logInfo("session latency", { sessionID, stage: "context-ready", step, elapsedMs: Math.round(performance.now() - latency.started) })
      let needsContinuation = false
      let sessionTurnBoundary = false
      let toolHookStopReason: string | undefined
      const toolHookStop = yield* Deferred.make<void>()
      let currentStep = step
      const awaitingTools = promotion && (store.awaitingToolResults
        ? yield* store.awaitingToolResults(sessionID)
        : (yield* getContext(sessionID)).findLast((message) => message.type === "assistant")?.finish === "tool-calls")
      const steering = querySource === "repl_main_thread" && !observedSession.parentID && !manualCompact
        ? yield* SessionLiveMessage.watchSteers(sessionID)
        : undefined
      const cutoff = promotion ? yield* EventV2.latestSequence(db, sessionID) : 0
      const queuedInput =
        promotion === "queue" ? yield* SessionInput.promoteNextQueuedInput(db, events, sessionID) : undefined
      const promotedInputs =
        promotion === "steer"
          ? yield* SessionInput.promoteSteerInputs(db, events, sessionID, cutoff)
          : promotion === "queue"
            ? [
                ...(queuedInput ? [queuedInput] : []),
                ...(yield* SessionInput.promoteSteerInputs(db, events, sessionID, cutoff)),
              ]
            : []
      const promoted = promotedInputs.length
      if (promoted > 0) currentStep = 1
      let blockedPrompts = 0
      for (const promotedInput of promotedInputs) {
        const input: Hook.UserPromptSubmitInput = {
          sessionID,
          transcriptPath: yield* transcripts.path(sessionID),
          agentID: querySource.startsWith("agent:") ? querySource.slice("agent:".length) : undefined,
          agentType: observedAgent.id,
          prompt: promotedInput.prompt.text,
          onProgress: (progress) => publishHookProgress(sessionID, "UserPromptSubmit", progress),
          onAsyncComplete: (completion) =>
            Effect.gen(function* () {
              yield* publishHookExecution(sessionID, "UserPromptSubmit", completion.execution)
              if (completion.execution.additionalContext)
                yield* publishHookVisible(
                  sessionID,
                  "UserPromptSubmit",
                  `<system-reminder>\n${completion.execution.additionalContext}\n</system-reminder>`,
                  { outcome: completion.execution.outcome, additionalContext: true, async: true },
                )
            }),
        }
        const result = yield* hooks.userPromptSubmitWithHistory
          ? hooks.userPromptSubmitWithHistory(input, getContext(sessionID))
          : hooks.userPromptSubmit({ ...input, messages: yield* getContext(sessionID) })
        for (const execution of result.executions) yield* publishHookExecution(sessionID, "UserPromptSubmit", execution)
        if (result.blockingErrors.length > 0 || result.preventContinuation) {
          blockedPrompts++
          yield* events.publish(SessionEvent.MessageRemoved, {
            sessionID,
            timestamp: yield* DateTime.now,
            messageID: promotedInput.id,
          })
          continue
        }
        for (const context of result.additionalContexts)
          yield* publishHookVisible(
            sessionID,
            "UserPromptSubmit",
            `<system-reminder>\n${context}\n</system-reminder>`,
            { outcome: "success", additionalContext: true },
          )
      }
      if (
        promoted > 0 &&
        blockedPrompts === promoted &&
        !awaitingTools
      )
        return {
          needsContinuation: false,
          finish: undefined,
          promoted: false,
          step: currentStep,
          maxTurns: observedAgent.info?.steps,
          taskBudget,
          inputIDs: promotedInputs.map((input) => input.id),
          blocked: true,
        }
      const prepared = yield* prepareCacheSafeParams(
        sessionID,
        {
          session: observedSession,
          agent: observedAgent,
          permissions: observedPermissions,
          initialized,
          forkTranscript,
        },
        manualCompact?.model,
      )
      const session = prepared.session
      if (!observedSession.parentID) yield* Effect.logInfo("session latency", { sessionID, stage: "tools-ready", step, elapsedMs: Math.round(performance.now() - latency.started) })
      const agent = prepared.agent
      const permissions = prepared.permissions
      const entries = prepared.entries
      const historyMessages = entries.map((entry) => entry.message)
      if (manualCompact && !SessionCompaction.hasMessagesToCompact([
        ...prepared.inheritedMessages,
        ...toLLMMessages(historyMessages),
      ])) return yield* new CompactionFailedError({ sessionID, message: SessionCompaction.NOT_ENOUGH_MESSAGES_ERROR })
      const planFileState = yield* Effect.cached(
        Effect.gen(function* () {
          const row = yield* db
            .select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
            .from(SessionTable)
            .where(eq(SessionTable.id, session.id))
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const planFilePath = SessionPlan.getPlanFilePath(row)
          return {
            path: planFilePath,
            content: yield* fs.readFileStringSafe(planFilePath).pipe(Effect.catch(() => Effect.succeed(undefined))),
          }
        }),
      )
      const cacheSafeParams = inheritedCacheSafeParams?.useExactTools === false
        ? {
            ...inheritedCacheSafeParams,
            systemPrompt: inheritedCacheSafeParams.systemPrompt.filter((part) => !AgentMemory.isPrompt(part.text)),
            userContext: {
              ...inheritedCacheSafeParams.userContext,
              ...Object.fromEntries(Object.entries(prepared.cacheSafeParams.userContext)
                .filter(([key]) => key === "agent-roster")),
            },
            systemContext: Object.fromEntries([
              ...Object.entries(inheritedCacheSafeParams.systemContext).filter(([key]) => key !== "core/agent-memory"),
              ...Object.entries(prepared.cacheSafeParams.systemContext).filter(([key]) => key === "core/agent-memory"),
            ]),
            toolUseContext: {
              ...inheritedCacheSafeParams.toolUseContext,
              model: prepared.cacheSafeParams.toolUseContext.model,
              ...(session.model?.variant
                ? {
                    thinking: prepared.cacheSafeParams.toolUseContext.thinking,
                    effort: prepared.cacheSafeParams.toolUseContext.effort,
                  }
                : {}),
              toolMaterialization: prepared.cacheSafeParams.toolUseContext.toolMaterialization,
            },
          }
        : (inheritedCacheSafeParams ?? prepared.cacheSafeParams)
      const model = cacheSafeParams.toolUseContext.model
      // A workflow reservation can cover several turns. Each provider request still
      // has to fit the resolved model's per-response output limit.
      const outputLimit = model.defaults?.limits?.output ?? model.route.defaults.limits?.output
      const requestMaxTokens = maxOutputTokensOverride !== undefined && outputLimit !== undefined && outputLimit > 0
        ? Math.min(maxOutputTokensOverride, outputLimit) : maxOutputTokensOverride
      const additionalSkills = cacheSafeParams.additionalDirectoryContext?.additionalDirectories.length
        ? yield* skills.listAdditional(cacheSafeParams.additionalDirectoryContext.additionalDirectories)
        : []
      const availableSkills = new Map((yield* skills.list()).map((skill) => [skill.name, skill]))
      for (const skill of additionalSkills) availableSkills.set(skill.name, skill)
      const spawnAgent = (spawn: Tool.SpawnInput): Effect.Effect<Tool.SpawnResult, unknown> =>
        Effect.gen(function* () {
          const session = yield* getSession(sessionID)
          const childAgent = spawn.agent ?? AgentV2.ID.make("general")
          const team = yield* teams.findBySession(session.id)
          const memberSubagent = team !== undefined && team.leadSessionID !== session.id &&
            session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
          if (memberSubagent && spawn.isolation === "worktree") {
            if (Option.isNone(execution))
              return yield* new TaskExecutionError({
                message: "Session execution is unavailable for teammate subagents",
              })
            const ordinary = yield* ordinaryTasks
            return yield* ordinary.start({
              parent: session,
              spawn: { ...spawn, contextMode: "fresh", runInBackground: false },
              sourceAgents: source.agents,
              sourceSkills: source.skills,
              sourcePermissions: source.permissions,
              cacheSafeParams: {
                ...cacheSafeParams,
                toolUseContext: {
                  ...cacheSafeParams.toolUseContext,
                  toolMaterialization: baseToolMaterialization,
                  thinking: request.thinking,
                },
              },
              execution: execution.value,
            })
          }
          if (
            spawn.teammate === true &&
            !memberSubagent &&
            !session.parentID &&
            session.metadata?.staticWorkflow === undefined &&
            session.metadata?.dynamicWorkflow === undefined
          ) {
            if (Option.isNone(execution)) return yield* new TaskExecutionError({ message: "Team execution is unavailable" })
            if (!team) return yield* new TaskExecutionError({ message: "Team session was not initialized" })
            const teammate = yield* teamTasks
            return yield* teammate.start({ parent: session, spawn: { ...spawn, contextMode: "fresh" },
              cacheSafeParams, execution: execution.value })
          }
          if (
            spawn.assistantMessageID &&
            !memberSubagent &&
            session.metadata?.staticWorkflow === undefined &&
            session.metadata?.dynamicWorkflow === undefined
          ) {
            if (Option.isNone(execution))
              return yield* new TaskExecutionError({ message: "Session execution is unavailable for ordinary Task" })
            const forkContext = spawn.contextMode === "fork" && !spawn.followupTo
              ? yield* withPublication(Effect.gen(function* () {
                  const current = yield* store.message(spawn.assistantMessageID!)
                  if (!current || current.sessionID !== session.id || current.message.type !== "assistant")
                    return yield* new TaskExecutionError({ message: "Fork source assistant message is unavailable" })
                  const snapshot = publisher.snapshot(current.message)
                  const content = snapshot.content.filter((part) =>
                    part.type !== "tool" || (part.state.status !== "pending" &&
                      !(part.provider?.executed && part.state.status === "running")),
                  ).map((part) => part.type === "reasoning"
                    // This response is still open: native reasoning signatures
                    // and item references are not yet safe to replay in a fork.
                    ? { type: "text" as const, id: part.id, text: part.text }
                    : part)
                  // Running tools stay owned by the parent. Close their snapshot
                  // pairs without waiting, replaying them, or inventing outcomes.
                  const pending = content.flatMap((part) => part.type === "tool" && part.state.status === "running"
                    ? [Message.tool(ToolResultPart.make({
                        id: part.id,
                        name: part.name,
                        result: "Tool execution is still running in the parent session.",
                      }))]
                    : [])
                  return {
                    ...cacheSafeParams,
                    systemPrompt: request.system,
                    systemContext: {},
                    userContext: {},
                    toolUseContext: {
                      ...cacheSafeParams.toolUseContext,
                      toolMaterialization: baseToolMaterialization,
                      model: request.model,
                      thinking: request.thinking,
                      effort: request.effort,
                    },
                    forkContextMessages: [
                      ...request.messages,
                      ...toLLMMessages([{ ...snapshot, content }], request.model),
                      ...pending,
                    ],
                  }
                }))
              : cacheSafeParams
            const inheritedModel = SessionRunnerModel.reference(request.model)
            const ordinary = yield* ordinaryTasks
            return yield* ordinary.start({
              sourceAgents: source.agents,
              sourceSkills: source.skills,
              sourcePermissions: source.permissions,
              parent: session,
              cacheSafeParams: spawn.contextMode === "fresh"
                ? { ...forkContext, toolUseContext: { ...forkContext.toolUseContext, toolMaterialization: baseToolMaterialization, thinking: request.thinking } }
                : forkContext,
              spawn: spawn.contextMode === "fork" && !spawn.followupTo
                ? {
                    ...spawn,
                    model: spawn.model ?? {
                      ...inheritedModel,
                      ...(session.model?.variant !== undefined && session.model.id === inheritedModel.id &&
                      session.model.providerID === inheritedModel.providerID
                        ? { variant: session.model.variant }
                        : {}),
                    },
                  }
                : spawn,
              execution: execution.value,
            })
          }
          const childID = SessionSchema.ID.create()
          const startedAt = Date.now()
          const agentResultContent = (messages: ReadonlyArray<SessionMessage.Message>) => {
            const message = messages.findLast(
              (message) =>
                message.type === "assistant" && message.content.some((part) => part.type === "text"),
            )
            if (!message || message.type !== "assistant") return []
            return message.content.flatMap((part) =>
              part.type === "text" ? [{ type: "text" as const, text: part.text }] : [],
            )
          }
          const isolate = yield* isolatedFork
          const dynamic = spawn.metadata?.dynamicWorkflow
          const canvas = typeof dynamic === "object" && dynamic !== null && "canvas" in dynamic && dynamic.canvas === true
          const fork = isolate(
            {
              id: childID,
              isolation: spawn.isolation,
              parent: session,
              prompt: Prompt.make({ text: spawn.prompt, system: spawn.system, files: spawn.files, format: spawn.format }),
              ...(memberSubagent ? { contextMode: "fresh" as const } : { contextMode: spawn.contextMode, teamMemberName: spawn.name }),
              cacheSafeParams: {
                ...cacheSafeParams,
                toolUseContext: {
                  ...cacheSafeParams.toolUseContext, agent: childAgent,
                  ...(canvas ? { thinking: request.thinking, effort: request.effort } : {}),
                },
                forkContextMessages: [...cacheSafeParams.forkContextMessages],
              },
              querySource: `agent:builtin:${childAgent}`,
              forkLabel: spawn.description,
              agent: childAgent,
              maxTurns: spawn.maxTurns,
              model: spawn.model,
              permissions: spawn.permissions,
              metadata: spawn.metadata,
              maxOutputTokensOverride: spawn.maxOutputTokens,
              runStopHooks: false,
              useExactTools: false,
            },
            { query, releaseCacheSafeParams, evaluateSubagentStop },
          ).pipe(
            Effect.provideService(AgentV2.Service, agents),
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provideService(Hook.Service, hooks),
            Effect.provideService(Location.Service, location),
            Effect.provideService(SessionStore.Service, store),
            Effect.onInterrupt(() => backgroundJobs.list().pipe(
              Effect.flatMap((jobs) => Effect.forEach(
                jobs.filter((job) => job.type === "monitor" && job.status === "running" && job.metadata?.sessionID === childID),
                (job) => backgroundJobs.cancel(job.id),
                { discard: true },
              )),
            )),
            Effect.map((result) => {
              const content = agentResultContent(result.messages)
              const totalToolUseCount = result.messages.reduce(
                (count, message) =>
                  count +
                  (message.type === "assistant" ? message.content.filter((part) => part.type === "tool").length : 0),
                0,
              )
              return {
                taskID: result.session.id,
                worktree: result.worktree,
                agentId: result.agentId,
                prompt: spawn.prompt,
                output: content.map((part) => part.text).join("\n"),
                content,
                totalToolUseCount,
                totalDurationMs: Date.now() - startedAt,
                totalTokens:
                  result.totalUsage.tokens.input +
                  result.totalUsage.tokens.output +
                  result.totalUsage.tokens.reasoning +
                  result.totalUsage.tokens.cache.read +
                  result.totalUsage.tokens.cache.write,
                usage: {
                  input_tokens: result.totalUsage.tokens.input,
                  output_tokens: result.totalUsage.tokens.output + result.totalUsage.tokens.reasoning,
                  cache_creation_input_tokens: result.totalUsage.tokens.cache.write,
                  cache_read_input_tokens: result.totalUsage.tokens.cache.read,
                  server_tool_use: null,
                  service_tier: null,
                  cache_creation: null,
                },
              }
            }),
          )
          if (memberSubagent || spawn.runInBackground !== true) {
            const result = yield* fork
            return { status: "completed" as const, ...result }
          }
          const displayName = spawn.name ?? spawn.description
          const resultFile = outputStore.taskFile?.(session.id, childID)
          if (resultFile) yield* resultFile.prepare
          const notify = (input: {
            status: TaskNotification.Status
            summary: string
            result?: string
            usage?: { totalTokens: number; toolUses: number; durationMs: number }
          }) =>
            Effect.uninterruptible(Effect.gen(function* () {
              const outputFile = resultFile
                ? yield* resultFile.complete(input.result || input.summary).pipe(
                    Effect.as(resultFile.path),
                    Effect.tapError(error => Effect.logWarning("Could not save background agent result", error)),
                    Effect.catch(() => Effect.succeed(undefined)),
                  )
                : undefined
              yield* SessionInput.admit(database.db, events, {
                id: SessionMessage.ID.make(`msg_task_notification_${childID}`),
                sessionID: session.id,
                prompt: Prompt.make({
                  text: TaskNotification.render({
                    taskID: childID,
                    ...(spawn.toolCallID ? { toolUseID: spawn.toolCallID } : {}),
                    outputFile,
                    ...input,
                  }),
                }),
                delivery: "steer",
                metadata: { origin: { kind: "task-notification" }, taskNotification: true },
              }).pipe(Effect.ignore)
            }))
          const job = yield* backgroundJobs.start({
            id: childID,
            type: "task",
            title: spawn.description,
            metadata: {
              parentSessionId: session.id,
              sessionId: childID,
              agent: childAgent,
              prompt: spawn.prompt,
              ...(spawn.name ? { name: spawn.name } : {}),
              background: true,
            },
            onCancel: store.context(childID).pipe(
              Effect.catch(() => Effect.succeed([])),
              Effect.map(agentResultContent),
              Effect.flatMap((content) =>
                notify({
                  status: "killed",
                  summary: `Agent "${displayName}" was stopped`,
                  ...(content.length > 0 ? { result: content.map((part) => part.text).join("\n") } : {}),
                }),
              ),
            ),
            run: fork.pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  if (Cause.hasInterruptsOnly(cause))
                    return notify({ status: "killed", summary: `Agent "${displayName}" was stopped` }).pipe(
                      Effect.andThen(Effect.failCause(cause)),
                    )
                  const error = Cause.squash(cause)
                  return notify({
                    status: "failed",
                    summary: `Agent "${displayName}" failed: ${error instanceof Error ? error.message : String(error)}`,
                  }).pipe(Effect.andThen(Effect.failCause(cause)))
                },
                onSuccess: (result) =>
                  notify({
                    status: "completed",
                    summary: `Agent "${displayName}" completed`,
                    ...(result.output ? { result: result.output } : {}),
                    usage: {
                      totalTokens: result.totalTokens,
                      toolUses: result.totalToolUseCount,
                      durationMs: result.totalDurationMs,
                    },
                  }).pipe(Effect.as(result.output)),
              }),
            ),
          })
          return {
            status: "async_launched" as const,
            taskID: job.id,
            agentId: childID,
            description: spawn.description,
            prompt: spawn.prompt,
            outputFile: resultFile?.path ?? "",
            canReadOutputFile: !!resultFile,
          }
        })
      const sendAgentMessage: NonNullable<Tool.Context["sendAgentMessage"]> = (input) =>
        Effect.gen(function* () {
        if (Option.isNone(execution))
          return yield* new TaskExecutionError({ message: "Agent execution is unavailable" })
        if (input.sender.sessionID !== session.id || input.sender.agent !== cacheSafeParams.toolUseContext.agent)
          return yield* new TaskExecutionError({ message: "Message sender does not match the current agent" })
        yield* AgentMessage.validateSender(db, input.sender)
        const target = yield* AgentMessage.resolve(db, session.id, input.targetSessionID)
        if (!target.task) {
          const admitted = yield* AgentMessage.admitMain(db, events, { ...input.sender, ...input })
          yield* execution.value.wake(target.target.id)
          return admitted
        }
          return yield* execution.value.messageTask ? execution.value.messageTask(input) : messageTask(input)
        })
      const sendTeamMessage: NonNullable<Tool.Context["sendTeamMessage"]> = (input) => {
        if (Option.isNone(execution)) return Effect.fail(new TaskExecutionError({ message: "Team execution is unavailable" }))
        if (input.sender.sessionID !== session.id || input.sender.agent !== cacheSafeParams.toolUseContext.agent)
          return Effect.fail(new TaskExecutionError({ message: "Team sender does not match the current agent" }))
        return teamTasks.pipe(Effect.flatMap((teammates) => teammates.message(input)), Effect.provideService(SessionExecution.Service, execution.value))
      }
      const lastUserIndex = entries.findLastIndex((entry) => entry.message.type === "user")
      const lastUser = lastUserIndex < 0 ? undefined : entries[lastUserIndex]?.message
      // Agent reports and background receipts are admitted as user messages.
      // They carry no CLI/Web system override and do not change the session's permission mode.
      const interactiveMode = (querySource === "repl_main_thread" || manualCompact !== undefined) &&
        !session.parentID && session.metadata?.interactive === true &&
        session.metadata.staticWorkflow === undefined && session.metadata.dynamicWorkflow === undefined
        ? PermissionModeRules.modes.find(mode => mode === session.metadata?.permissionMode)
        : undefined
      const turnSystem = (lastUser?.type === "user" ? lastUser.system : undefined) ??
        (interactiveMode ? permissionModeSystemPrompt(interactiveMode) : undefined)
      // Only trusted admission provenance enables this single-response boundary.
      // Workflow agents retain their execution tools and question permissions.
      const workflowNotification = querySource === "repl_main_thread" && !session.parentID &&
        lastUser?.type === "user" && lastUser.metadata?.workflowNotification === true &&
        lastUser.metadata.taskNotification === true &&
        Schema.is(Schema.Struct({ kind: Schema.Literal("task-notification") }))(lastUser.metadata.origin)
      const previousAssistant = entries.slice(lastUserIndex + 1).findLast(entry => entry.message.type === "assistant")?.message
      const workflowProgressResponse = querySource === "repl_main_thread" && !session.parentID &&
        previousAssistant?.type === "assistant" && previousAssistant.content.some(part =>
          part.type === "tool" && part.name === "TaskOutput" && part.provider?.executed !== true &&
          part.state.status === "completed" &&
          Schema.is(Schema.Struct({ sessionResponseBoundary: Schema.Literal(true) }))(part.state.structured.metadata))
      const singleResponse = workflowNotification || workflowProgressResponse
      const responseGuidance = workflowNotification
        ? "This turn reports a trusted background workflow notification. Give one concise response summarizing only the supplied milestone, warning, blocker, or final result, then stop. This request has no tools and tool_choice is none. Output only a user-facing explanation in the conversation's language; do not emit tool calls, DSML/XML tool markup, or requests to read or inspect files. Historical tool calls are prior work, not tools available now. If user input is needed, accurately relay the question. Do not poll, inspect status, launch or retry tasks, or resume execution; the workflow coordinator owns that work. Do not claim completion beyond the notification's evidence."
        : workflowProgressResponse
          ? "TaskOutput returned a snapshot of a background task or workflow. Answer the user's progress question now, in the conversation's language, then stop. This request has no tools and tool_choice is none. Output only a user-facing explanation; do not emit tool calls, DSML/XML tool markup, or requests to read or inspect files. Historical tool calls are prior work, not tools available now. Summarize the current phase, verified completed work, ongoing work, blockers and any unknowns using only this snapshot. Distinguish a finished child task from the overall workflow state. Do not poll again, wait, launch or retry tasks, or claim results that the snapshot does not establish. The workflow coordinator owns execution independently."
          : undefined
      const subtask = lastUser?.type === "user" && !singleResponse ? lastUser.subtask : undefined
      const commandCallID = lastUser ? `command_${lastUser.id}` : undefined
      const pendingSubtask = subtask && !entries.slice(lastUserIndex + 1).some((entry) =>
        entry.message.type === "assistant" && entry.message.content.some((part) => part.type === "tool" && part.id === commandCallID))
        ? subtask : undefined
      const interactive = querySource === "repl_main_thread" && !session.parentID && !singleResponse &&
        session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
      const skipSkills = interactive && lastUser?.type === "user" &&
        (lastUser.tools?.skill === false || SkillGuidance.optedOut(lastUser.text))
      const toolOverrides = lastUser?.type === "user"
        ? skipSkills ? { ...lastUser.tools, skill: false } : lastUser.tools
        : undefined
      const cachedTools = singleResponse ? undefined : cacheSafeParams.toolUseContext.toolMaterialization
      // A parent can launch a Static Workflow mid-turn. Its progress observer
      // must follow current ownership, including when provider parameters are reused.
      const hideTaskOutput = cachedTools?.definitions.some(tool => tool.name === "TaskOutput") &&
        session.metadata?.staticWorkflow === undefined && !(yield* backgroundJobs.list()).some(job =>
          job.metadata?.parentSessionId === session.id && job.metadata.coordinator_manages_planning === true)
      const unfilteredToolMaterialization = cachedTools && hideTaskOutput
        ? ToolRegistry.without(cachedTools, new Set(["TaskOutput"]))
        : cachedTools
      const filtersTools = Object.values(toolOverrides ?? {}).includes(false)
      const filteredDefinitions = filtersTools
        ? unfilteredToolMaterialization?.definitions.filter((definition) => {
            const override = toolOverrides && Object.hasOwn(toolOverrides, definition.name) ? toolOverrides[definition.name] : undefined
            if (override !== undefined) return override
            if (toolOverrides?.["*"] === false && definition.isMcp !== true) return false
            return true
          })
        : unfilteredToolMaterialization?.definitions
      const baseToolMaterialization: ToolRegistry.Materialization | undefined =
        unfilteredToolMaterialization && filtersTools
          ? {
              definitions: filteredDefinitions ?? [],
              settle: (input) => unfilteredToolMaterialization.settle({ ...input, definitions: filteredDefinitions }),
            }
          : unfilteredToolMaterialization
      const format = lastUser?.type === "user" && !singleResponse ? lastUser.format : undefined
      const structuredFormat = format?.type === "json_schema" ? format : undefined
      const structuredResult = structuredFormat ? StructuredOutput.create(structuredFormat.schema) : undefined
      if (structuredResult && "error" in structuredResult) {
        const assistantMessageID = SessionMessage.ID.create()
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID: session.id,
          timestamp: yield* DateTime.now,
          assistantMessageID,
          agent: agent.id,
          model: {
            id: ModelV2.ID.make(model.id),
            providerID: ProviderV2.ID.make(model.provider),
            ...(session.model?.variant === undefined ? {} : { variant: session.model.variant }),
          },
        })
        yield* events.publish(SessionEvent.Step.Failed, {
          sessionID: session.id,
          timestamp: yield* DateTime.now,
          assistantMessageID,
          error: {
            type: "structured_output",
            message: `Invalid structured output schema: ${structuredResult.error}`,
            retries: 0,
          },
        })
        return {
          needsContinuation: false,
          finish: undefined,
          promoted: promoted > 0,
          step: currentStep,
          maxTurns: agent.info?.steps,
          taskBudget,
          inputIDs: promotedInputs.map((input) => input.id),
          assistantMessageID,
          failed: true,
        }
      }
      const structuredState = {
        provided: false,
        output: undefined as unknown,
        calls: 0,
      }
      const structuredTool = structuredResult && "tool" in structuredResult ? structuredResult.tool : undefined
      const definitions = structuredTool
        ? [
            ...(baseToolMaterialization?.definitions.filter(
              (definition) => definition.name !== StructuredOutput.NAME,
            ) ?? []),
            Tool.definition(StructuredOutput.NAME, structuredTool),
          ]
        : baseToolMaterialization?.definitions
      const sessionTools: ToolRegistry.Materialization | undefined = structuredTool
        ? {
            definitions: definitions ?? [],
            settle: (input) => {
              if (input.call.name !== StructuredOutput.NAME)
                return baseToolMaterialization
                  ? baseToolMaterialization.settle({ ...input, definitions })
                  : Effect.succeed({
                      result: { type: "error" as const, value: `Unknown tool: ${input.call.name}` },
                    })
              structuredState.calls++
              return Tool.settle(structuredTool, input.call, {
                sessionID: input.sessionID,
                agent: input.agent,
                model: { id: ModelV2.ID.make(model.id), providerID: ProviderV2.ID.make(model.provider) },
                assistantMessageID: input.assistantMessageID,
                toolCallID: input.call.id,
                tools: definitions,
                skills: additionalSkills,
                spawnAgent,
                agentSource: source.agents,
                permissionSource: source.permissions,
                sendAgentMessage,
                sendTeamMessage,
                interruptSession,
              }).pipe(
                Effect.map((output) => {
                  structuredState.provided = true
                  structuredState.output = output.structured
                  return { result: ToolOutput.toResultValue(output), output }
                }),
                Effect.catchTag("LLM.ToolFailure", (error) =>
                  Effect.succeed({ result: { type: "error" as const, value: error.message } }),
                ),
              )
            },
          }
        : baseToolMaterialization
      const reads = interactive && !subtask && lastUser?.type === "user" && sessionTools
        ? WorkspaceReads.prepare(lastUser, historyMessages.slice(lastUserIndex + 1), sessionTools.definitions)
        : undefined
      const toolMaterialization = reads && sessionTools ? { ...sessionTools, definitions: reads.definitions } : sessionTools
      const previousStructuredCalls = entries
        .slice(lastUserIndex + 1)
        .flatMap((entry) =>
          entry.message.type === "assistant"
            ? entry.message.content.filter((part) => part.type === "tool" && part.name === StructuredOutput.NAME)
            : [],
        ).length
      const messages = inheritedCacheSafeParams
        ? [...inheritedCacheSafeParams.forkContextMessages, ...prepared.cacheSafeParams.forkContextMessages]
        : [...prepared.cacheSafeParams.forkContextMessages]
      const budget = cacheSafeParams.toolUseContext.contentReplacementState
        ? yield* ToolResultBudget.apply({
            sessionID: session.id,
            messages,
            state: cacheSafeParams.toolUseContext.contentReplacementState,
            store: outputStore,
          })
        : { messages, newlyReplaced: [] }
      const microcompact = Microcompact.apply({
        messages: budget.messages,
        querySource,
        lastAssistantTime: entries
          .findLast((entry) => entry.message.type === "assistant")
          ?.message.time.created.pipe(DateTime.toEpochMillis),
        settings: microcompactSettings,
      })
      const repairedMessages = PairToolResults.repair(microcompact.messages)
      const nestedMemory = yield* NestedMemory.prepare({
        messages: historyMessages,
        root: location.directory,
        fs,
        config,
        global,
        location,
        onClaudeInstructionLoaded: (loaded) =>
          (hooks.instructionsLoaded?.({
            sessionID: session.id,
            filePath: String(loaded.file.path),
            memoryType: loaded.file.scope,
            loadReason: loaded.loadReason,
            globs: loaded.file.globs,
            triggerFilePath: loaded.triggerPath,
            parentFilePath: loaded.file.parent === undefined ? undefined : String(loaded.file.parent),
          }) ?? Effect.void).pipe(
            Effect.catch(() => Effect.void),
            Effect.forkIn(layerScope),
            Effect.asVoid,
          ),
      })
      const nestedMemoryMessages = nestedMemory
        ? nestedMemory.attachments.map((attachment) => {
            const messageID = SessionMessage.ID.create()
            const text = NestedMemory.message(attachment)
            const metadata = NestedMemory.attachmentMetadata(attachment)
            return { messageID, text, metadata }
          })
        : []
      for (const nested of nestedMemoryMessages) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: nested.messageID,
          timestamp: yield* DateTime.now,
          text: nested.text,
          metadata: nested.metadata,
        })
      }
      if (nestedMemory) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          text: "",
          metadata: NestedMemory.processedMetadata(nestedMemory.processedTriggerIDs),
        })
      }
      const messagesWithNestedMemory = [
        ...repairedMessages,
        ...nestedMemoryMessages.map((nested) =>
          Message.make({
            id: nested.messageID,
            role: "user",
            content: nested.text,
            metadata: nested.metadata,
          }),
        ),
      ]
      const teammatePlan = TeamPlan.active(session.id, session.metadata)
      const planAgent = teammatePlan ? "plan" : agent.id
      const needsPlanModeContext = PlanModePrompt.needsContext(historyMessages, planAgent)
      const planModeContext = needsPlanModeContext ? yield* planFileState : undefined
      const planModeReminders = planModeContext
        ? PlanModePrompt.prepare({
            messages: historyMessages,
            agent: planAgent,
            teammate: teammatePlan,
            path: planModeContext.path,
            exists: planModeContext.content !== undefined,
          })
        : []
      for (const planMode of planModeReminders) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          text: planMode.text,
          metadata: planMode.metadata,
        })
      }
      const messagesWithPlanMode = [
        ...messagesWithNestedMemory,
        ...planModeReminders.map((planMode) =>
          Message.make({ role: "user", content: planMode.text, metadata: planMode.metadata }),
        ),
      ]
      const deferred = DeferredTools.prepare({
        model,
        localSearch: interactive && !structuredFormat && !subtask,
        tools: toolMaterialization?.definitions ?? [],
        messages: skipSkills ? SkillGuidance.withoutSkills(messagesWithPlanMode) : messagesWithPlanMode,
      })
      const agentListing = AgentListing.prepare({
        agents: yield* agents.all(),
        tools: toolMaterialization?.definitions ?? [],
        permissions,
        messages: deferred.messages,
      })
      const mcpInstructionsDelta = MCPInstructionsDelta.enabled()
        ? MCPInstructionsDelta.prepare({
            servers: yield* mcpInstructions.list(session.id),
            messages: deferred.messages,
          })
        : undefined
      const deferredDeltaMessage = deferred.delta ? DeferredTools.deltaMessage(deferred.delta) : undefined
      const deferredDeltaMessageID = deferredDeltaMessage ? SessionMessage.ID.create() : undefined
      const deferredDeltaMetadata = deferred.delta
        ? {
            deferredToolsDelta: {
              addedNames: [...deferred.delta.addedNames],
              removedNames: [...deferred.delta.removedNames],
            },
          }
        : undefined
      if (deferred.delta && deferredDeltaMessage && deferredDeltaMessageID) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: deferredDeltaMessageID,
          timestamp: yield* DateTime.now,
          text: deferredDeltaMessage,
          metadata: deferredDeltaMetadata,
        })
      }
      const agentListingMessageID = agentListing ? SessionMessage.ID.create() : undefined
      const agentListingMetadata = agentListing
        ? {
            agentListingDelta: agentListing.delta,
          }
        : undefined
      if (agentListing && agentListingMessageID) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: agentListingMessageID,
          timestamp: yield* DateTime.now,
          text: agentListing.message,
          metadata: agentListingMetadata,
        })
      }
      const mcpInstructionsMessageID = mcpInstructionsDelta ? SessionMessage.ID.create() : undefined
      const mcpInstructionsMetadata = mcpInstructionsDelta
        ? {
            mcpInstructionsDelta: mcpInstructionsDelta.delta,
          }
        : undefined
      if (mcpInstructionsDelta && mcpInstructionsMessageID) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id,
          messageID: mcpInstructionsMessageID,
          timestamp: yield* DateTime.now,
          text: mcpInstructionsDelta.message,
          metadata: mcpInstructionsMetadata,
        })
      }
      const messagesWithDeferredDelta =
        deferredDeltaMessage && deferredDeltaMessageID
          ? [
              ...deferred.messages,
              Message.make({
                id: deferredDeltaMessageID,
                role: "user",
                content: deferredDeltaMessage,
                metadata: deferredDeltaMetadata,
              }),
            ]
          : deferred.messages
      const requestMessages =
        agentListing && agentListingMessageID
          ? [
              ...messagesWithDeferredDelta,
              Message.make({
                id: agentListingMessageID,
                role: "user",
                content: agentListing.message,
                metadata: agentListingMetadata,
              }),
            ]
          : messagesWithDeferredDelta
      const messagesWithMCPInstructions =
        mcpInstructionsDelta && mcpInstructionsMessageID
          ? [
              ...requestMessages,
              Message.make({
                id: mcpInstructionsMessageID,
                role: "user",
                content: mcpInstructionsDelta.message,
                metadata: mcpInstructionsMetadata,
              }),
            ]
          : requestMessages
      const thinking =
        lastUser?.type === "user"
          ? (lastUser.execution?.thinking ?? cacheSafeParams.toolUseContext.thinking)
          : cacheSafeParams.toolUseContext.thinking
      const effort =
        lastUser?.type === "user"
          ? (lastUser.execution?.effort ?? cacheSafeParams.toolUseContext.effort)
          : cacheSafeParams.toolUseContext.effort
      const anthropicBetas = model.route.protocol === "anthropic-messages"
        ? yield* Effect.promise(async () => {
            const { effortBetaHeader, taskBudgetBetaHeader } = await import("@stodex-ai/llm/protocols/anthropic-messages")
            return [
              deferred.enabled ? DeferredTools.TOOL_SEARCH_BETA_HEADER : undefined,
              effortBetaHeader(model, effort),
              taskBudgetBetaHeader(model, taskBudget),
            ].filter((header): header is string => header !== undefined)
          })
        : []
      const anthropicBeta = anthropicBetas.length > 0 ? DeferredTools.betaHeader(model, anthropicBetas) : undefined
      const toolGuidance = agent.info?.system
        ? undefined
        : ToolGuidance.render(toolMaterialization?.definitions ?? [], deferred.enabled)
      // Memory sidechains reuse the exact parent prefix. Ordinary child agents
      // must not inherit the parent's user-facing reporting responsibility.
      const preserveToolGuidance = inheritedCacheSafeParams !== undefined && inheritedCacheSafeParams.useExactTools !== false
      const rosterPrompt = cacheSafeParams.userContext["agent-roster"]
        ? `<system-reminder>\n${cacheSafeParams.userContext["agent-roster"]}\n</system-reminder>`
        : undefined
      // Read durable state each turn without moving an unchanged reminder past the latest tool results.
      const todoReminder = querySource === "repl_main_thread" && !session.parentID &&
        toolMaterialization?.definitions.some((tool) => tool.name === "todowrite")
        ? ToolGuidance.todoReminder(yield* todos.get(session.id), deferred.enabled)
        : undefined
      const taskReminder = querySource === "repl_main_thread" && !session.parentID && !manualCompact &&
        session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined &&
        toolMaterialization?.definitions.some((tool) => tool.name === "TaskUpdate")
        ? ToolGuidance.taskReminder(
          yield* tasks.list(TaskStore.sessionListID(session.id, session.metadata, prepared.team)),
          deferred.enabled,
        )
        : undefined
      const checklist = [todoReminder, taskReminder].filter(Boolean).join("\n")
      const checklistInput = querySource === "repl_main_thread" && !session.parentID
        ? ToolGuidance.placeChecklist(messagesWithMCPInstructions, historyMessages, checklist)
        : { messages: messagesWithMCPInstructions, placement: undefined }
      const workflowGeneration = Workbench.workflowSampling(session.metadata?.dynamicWorkflow)
      const transformed = yield* sessionPlugin.transformRequest({
        sessionID: session.id,
        agent: agent.id,
        variant: session.model?.variant ?? agent.info?.model?.variant,
        message:
          lastUser?.type === "user"
            ? {
                id: lastUser.id,
                prompt: Prompt.fromUserMessage(lastUser) as DeepMutable<ReturnType<typeof Prompt.fromUserMessage>>,
              }
            : undefined,
        request: LLM.request({
          model,
          querySource,
          thinking,
          effort,
          http: anthropicBeta ? { headers: { "anthropic-beta": anthropicBeta } } : undefined,
          generation: requestMaxTokens === undefined && !workflowGeneration ? undefined : { ...workflowGeneration, maxTokens: requestMaxTokens },
          providerOptions: {
            openai: { promptCacheKey: cacheSafeParams.toolUseContext.promptCacheKey },
            ...(taskBudget === undefined ? {} : { anthropic: { taskBudget } }),
          },
          cache: skipCacheWrite ? { tools: true, system: true } : undefined,
          system: [
            ...cacheSafeParams.systemPrompt.filter(
              (part) =>
                !/^You are powered by the model [^/\s]+\/[^\s]+\.$/.test(part.text) &&
                (part.text !== TaskNotification.reportingGuidance ||
                  (preserveToolGuidance && ["session_memory", "extract_memories", "auto_dream"].includes(querySource))) &&
                (preserveToolGuidance || !part.text.startsWith(ToolGuidance.heading + "\n")),
            ),
            ...(toolGuidance && !preserveToolGuidance ? [SystemPart.make(toolGuidance)] : []),
            ...(rosterPrompt && !cacheSafeParams.systemPrompt.some((part) => part.text === rosterPrompt)
              ? [SystemPart.make(rosterPrompt)] : []),
            ...(turnSystem ? [SystemPart.make(turnSystem)] : []),
            ...Object.entries(cacheSafeParams.systemContext)
              .map(([key, part]) => !skipSkills ? part : key === "baseline"
                ? SkillGuidance.withoutCatalog(part)
                : key === "core/claude-add-dir-skills" ? "" : part)
              .filter((part) => part.length > 0)
              .map(SystemPart.make),
            ...(structuredFormat ? [SystemPart.make(StructuredOutput.SYSTEM_PROMPT)] : []),
            // Manual compaction estimates the next conversation request, not its summary prompt.
            ...((querySource === "repl_main_thread" || manualCompact !== undefined) && !session.parentID &&
              session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
              ? [SystemPart.make(TaskNotification.reportingGuidance)] : []),
            SystemPart.make(`You are powered by the model ${model.provider}/${model.id}.`),
          ],
          messages: checklistInput.messages,
          tools: deferred.tools,
          toolChoice: singleResponse || (reads?.guidance && !deferred.tools.length) ? "none" : structuredFormat ? "required" : undefined,
        }),
      }).pipe(Effect.map((request) => {
        const messages = ComputerScreenshots.retain(request.messages)
        // Enforce the reporting-only boundary after plugins transform the request.
        // Historical tool messages must not make a gateway infer available tools.
        if (responseGuidance) return LLM.updateRequest(request, {
          messages,
          tools: [],
          toolChoice: "none",
          system: [...request.system, SystemPart.make(responseGuidance)],
        })
        if (reads?.guidance && (!reads.complete || request.tools.length)) return LLM.updateRequest(request, {
          messages,
          system: [...request.system, SystemPart.make(reads.guidance)],
        })
        return messages === request.messages ? request : { ...request, messages }
      }))
      // Keep the no-tools boundary after the last result. Some providers otherwise
      // imitate a previous call in plain text even with tool_choice set to none.
      const request = reads?.complete && reads.guidance && !transformed.tools.length
        ? LLM.updateRequest(transformed, {
            toolChoice: "none",
            messages: [...transformed.messages, Message.system(
              reads.guidance + " This is the final answer. No tools are available. Return only the answer in the user's requested format, without commands, tool calls or DSML/XML tool markup.",
            )],
          })
        : transformed
      PromptCacheBreak.record({ request, querySource, trackingID: session.id })
      const restoreFile = toolMaterialization
        ? (filename: string, range?: SessionCompaction.FileReadRange) =>
            toolMaterialization
              .settle({
                sessionID: session.id,
                agent: agent.id,
                assistantMessageID: SessionMessage.ID.create(),
                call: {
                  type: "tool-call",
                  id: `post-compact-read-${SessionMessage.ID.create()}`,
                  name: "read",
                  input: { path: filename, ...range },
                },
                definitions: toolMaterialization.definitions,
              })
              .pipe(
                Effect.map((settlement) => (settlement.result.type === "error" ? undefined : settlement.result)),
                Effect.catch(() => Effect.succeed(undefined)),
              )
        : undefined
      const postCompactContext = yield* Effect.cached(
        Effect.gen(function* () {
          const instructions = yield* InstructionContext.resolvePaths({ fs, config, global, location }).pipe(
            Effect.map((resolved) => [...resolved.paths, ...resolved.configuredPaths, ...resolved.claudePaths]),
            Effect.catch(() => Effect.succeed([])),
          )
          const plan = yield* planFileState
          return {
            excludedFilePaths: new Set(
              [...instructions, ...(plan ? [plan.path] : [])].map((file) => path.resolve(file)),
            ),
            planFile: plan?.content ? { path: plan.path, content: plan.content } : undefined,
            planMode:
              agent.id === AgentV2.ID.make("plan") && plan
                ? { path: plan.path, exists: plan.content !== undefined }
                : undefined,
            asyncAgents: yield* backgroundJobs.list().pipe(
              Effect.map((jobs) =>
                jobs.filter(
                  (job) =>
                    job.type === "task" &&
                    job.metadata?.parentSessionId === session.id &&
                    job.metadata?.background === true &&
                    job.metadata?.retrieved !== true,
                ),
              ),
              Effect.map((jobs) => jobs.flatMap((job) => {
                // Ordinary Task IDs identify a run; only sessionId identifies its transcript.
                // Older background jobs used the child session ID as their job ID.
                const childID = job.metadata?.sessionId ?? job.id
                return Schema.is(SessionSchema.ID)(childID) && childID !== session.id ? [{ job, childID }] : []
              })),
              Effect.flatMap((jobs) =>
                Effect.forEach(jobs, (entry) =>
                  transcripts.path(entry.childID).pipe(
                    Effect.map((outputFilePath) => ({
                      agentID: entry.job.id,
                      description: entry.job.title ?? entry.job.id,
                      status:
                        entry.job.status === "error"
                          ? ("failed" as const)
                          : entry.job.status === "cancelled"
                            ? ("killed" as const)
                            : entry.job.status,
                      retrieved: entry.job.metadata?.retrieved === true,
                      deltaSummary:
                        entry.job.status === "running" && typeof entry.job.metadata?.progressSummary === "string"
                          ? entry.job.metadata.progressSummary
                          : (entry.job.error ?? null),
                      outputFilePath,
                    })),
                  ),
                ),
              ),
            ),
            agentListing: AgentListing.prepare({
              agents: yield* agents.all(),
              tools: toolMaterialization?.definitions ?? [],
              permissions: PermissionV2.merge(agent.info?.permissions ?? [], yield* store.permissions(session.id)),
              messages: [],
            }),
            mcpInstructions: MCPInstructionsDelta.enabled()
              ? MCPInstructionsDelta.prepare({
                  servers: yield* mcpInstructions.list(session.id),
                  messages: [],
                })
              : undefined,
          }
        }),
      )
      for (const record of budget.newlyReplaced) {
        yield* events.publish(SessionEvent.ContentReplacement, {
          sessionID: session.id,
          timestamp: yield* DateTime.now,
          messageID: SessionMessage.ID.create(),
          toolUseID: record.toolUseId,
          replacement: record.replacement,
        })
      }
      for (const replacement of microcompact.replacements) {
        cacheSafeParams.toolUseContext.contentReplacementState?.seenIds.add(replacement.toolUseID)
        cacheSafeParams.toolUseContext.contentReplacementState?.replacements.set(
          replacement.toolUseID,
          replacement.replacement,
        )
        yield* events.publish(SessionEvent.ContentReplacement, {
          sessionID: session.id,
          timestamp: yield* DateTime.now,
          messageID: SessionMessage.ID.create(),
          toolUseID: replacement.toolUseID,
          replacement: replacement.replacement,
        })
      }
      latestCacheSafeParams.set(session.id, {
        // A notification's single-response restrictions belong to that turn,
        // not to the maintenance forks that update memory after it finishes.
        systemPrompt: request.system.filter(part => part.text !== responseGuidance && part.text !== reads?.guidance),
        userContext: cacheSafeParams.userContext,
        systemContext: {},
        additionalDirectoryContext: cacheSafeParams.additionalDirectoryContext,
        toolUseContext: {
          ...cacheSafeParams.toolUseContext,
          agent: agent.id,
          model,
          toolMaterialization: singleResponse ? cacheSafeParams.toolUseContext.toolMaterialization : baseToolMaterialization,
        },
        forkContextMessages: transformed.messages,
      })
      if (manualCompact) {
        const compacted = yield* compaction.compactNow({
          sessionID: session.id,
          requestID: manualCompact.requestID,
          entries,
          prefix: prepared.inheritedMessages,
          model,
          request,
          customInstructions: manualCompact.customInstructions,
          reason: manualCompact.reason ?? "manual",
          transcriptPath: yield* transcripts.path(session.id),
          agentType: agent.id,
          availableTools: toolMaterialization?.definitions ?? [],
          availableSkills: Array.from(availableSkills.values()),
          restoreFile,
          excludedFilePaths: postCompactContext.pipe(Effect.map((context) => context.excludedFilePaths)),
          normalizeFilePath: (filename) => path.resolve(location.directory, filename),
          planFile: postCompactContext.pipe(Effect.map((context) => context.planFile)),
          planMode: postCompactContext.pipe(Effect.map((context) => context.planMode)),
          asyncAgents: postCompactContext.pipe(Effect.map((context) => context.asyncAgents)),
          agentListing: postCompactContext.pipe(Effect.map((context) => context.agentListing)),
          mcpInstructions: postCompactContext.pipe(Effect.map((context) => context.mcpInstructions)),
        })
        if (!compacted) return yield* new CompactionFailedError({ sessionID: session.id })
        latestContextRequests.delete(session.id)
        PromptCacheBreak.notifyCompaction(querySource, session.id)
        latestCacheSafeParams.delete(session.id)
        instructionsLoadedSessions.delete(session.id)
        instructionsLoadedReasons.set(session.id, "compact")
        return {
          needsContinuation: false,
          finish: undefined,
          promoted: false,
          step: currentStep,
          maxTurns: agent.info?.steps,
          taskBudget,
          inputIDs: promotedInputs.map((input) => input.id),
        }
      }
      const measurement = measureCompactionInput(request, entries)
      const proactivelyCompacted = yield* compaction.compactIfNeeded({
        measurement,
        sessionID: session.id,
        entries,
        prefix: prepared.inheritedMessages,
        model,
        request,
        transcriptPath: yield* transcripts.path(session.id),
        agentType: agent.id,
        availableTools: toolMaterialization?.definitions ?? [],
        availableSkills: Array.from(availableSkills.values()),
        restoreFile,
        excludedFilePaths: postCompactContext.pipe(Effect.map((context) => context.excludedFilePaths)),
        normalizeFilePath: (filename) => path.resolve(location.directory, filename),
        planFile: postCompactContext.pipe(Effect.map((context) => context.planFile)),
        planMode: postCompactContext.pipe(Effect.map((context) => context.planMode)),
        asyncAgents: postCompactContext.pipe(Effect.map((context) => context.asyncAgents)),
        agentListing: postCompactContext.pipe(Effect.map((context) => context.agentListing)),
        mcpInstructions: postCompactContext.pipe(Effect.map((context) => context.mcpInstructions)),
      })
      if (proactivelyCompacted) {
        latestContextRequests.delete(session.id)
        PromptCacheBreak.notifyCompaction(querySource, session.id)
        return yield* Effect.die(continueAfterCompaction(currentStep, taskBudgetAfterCompaction(entries, taskBudget)))
      }
      const snapshotStart = performance.now()
      const startSnapshot = yield* snapshots.capture()
      const snapshotMs = Math.round(performance.now() - snapshotStart)
      const publisher = createLLMEventPublisher(events, {
        sessionID: session.id,
        agent: cacheSafeParams.toolUseContext.agent,
        model: {
          id: ModelV2.ID.make(model.id),
          providerID: ProviderV2.ID.make(model.provider),
          ...(session.model?.variant === undefined ? {} : { variant: session.model.variant }),
        },
        snapshot: startSnapshot,
      })
      const withPublication = Semaphore.makeUnsafe(1).withPermit
      const publish = (event: LLMEvent, outputPaths: ReadonlyArray<string> = []) =>
        withPublication(publisher.publish(event, outputPaths))
      const publishToolHookResult = Effect.fnUntraced(function* (
        event: Hook.Event,
        result: {
          readonly executions: ReadonlyArray<Hook.Execution>
          readonly additionalContexts?: ReadonlyArray<string>
          readonly blockingErrors?: ReadonlyArray<string>
          readonly preventContinuation?: boolean
          readonly stopReason?: string
        },
        publishBlockingErrors: boolean,
      ) {
        for (const execution of result.executions) yield* publishHookExecution(session.id, event, execution)
        for (const context of result.additionalContexts ?? [])
          yield* publishHookVisible(session.id, event, `<system-reminder>\n${context}\n</system-reminder>`, {
            outcome: "success",
            additionalContext: true,
          })
        if (publishBlockingErrors)
          for (const blockingError of result.blockingErrors ?? [])
            yield* publishHookVisible(session.id, event, `${event} hook feedback:\n${blockingError}`, {
              outcome: "blocking",
            })
        if (result.preventContinuation)
          yield* publishHookVisible(
            session.id,
            event,
            `<system-reminder>\n${result.stopReason ?? `Execution stopped by ${event} hook`}\n</system-reminder>`,
            { outcome: "blocking", preventContinuation: true },
          )
      })
      const onToolHookAsyncComplete = (event: Hook.Event) => (completion: Hook.AsyncCompletion) =>
        Effect.gen(function* () {
          yield* publishHookExecution(session.id, event, completion.execution)
          if (completion.execution.additionalContext)
            yield* publishHookVisible(
              session.id,
              event,
              `<system-reminder>\n${completion.execution.additionalContext}\n</system-reminder>`,
              { outcome: completion.execution.outcome, additionalContext: true, async: true },
            )
          if (completion.execution.systemMessage)
            yield* publishHookVisible(
              session.id,
              event,
              `<system-reminder>\n${completion.execution.systemMessage}\n</system-reminder>`,
              { outcome: completion.execution.outcome, systemMessage: true, async: true },
            )
        })
      if (compaction.isAtBlockingLimit({ model, request, projectedInput: measurement.estimate.projectedInput })) {
        yield* publish(LLMEvent.providerError({ message: SessionCompaction.PROMPT_TOO_LONG_ERROR_MESSAGE }))
        return {
          needsContinuation: false,
          finish: undefined,
          promoted: promoted > 0,
          step: currentStep,
          maxTurns: agent.info?.steps,
          taskBudget,
          inputIDs: promotedInputs.map((input) => input.id),
          assistantMessageID: publisher.messageID(),
          failed: true,
        }
      }
      if (checklistInput.placement && !pendingSubtask) {
        yield* events.publish(SessionEvent.Synthetic, {
          sessionID: session.id, messageID: SessionMessage.ID.create(), timestamp: yield* DateTime.now, text: "",
          metadata: { modelVisible: false, checklistPlacement: checklistInput.placement },
        })
      }
      latestContextRequests.set(session.id, contextRequestView(request, toolMaterialization?.definitions ?? []))
      let receivedFinish = false
      let overflowFailure: ProviderErrorEvent | undefined
      let fallbackFailure: ProviderErrorEvent | undefined
      const handoff = interactive && steering && !structuredFormat && !pendingSubtask
        ? yield* Deferred.make<void>()
        : undefined
      const turn = { sealed: false, yielded: false }
      if (handoff) steering?.listen(cutoff, () => {
        if (turn.sealed || turn.yielded) return
        turn.yielded = true
        Deferred.doneUnsafe(handoff, Effect.void)
      })
      const continued = () => ({
        // The outer loop checks pending steers before declaring the session idle.
        // Do not charge a partial answer against the previous agent step limit.
        needsContinuation: false,
        finish: undefined,
        promoted: promoted > 0,
        step: currentStep,
        maxTurns: agent.info?.steps,
        taskBudget,
        inputIDs: promotedInputs.map((input) => input.id),
        assistantMessageID: publisher.messageID(),
      })
      if (turn.yielded) return continued()
      // A slash command can explicitly dispatch a subagent. Feed its durable
      // call through the same tool settlement path before the next provider turn.
      latency.provider = performance.now()
      if (!pendingSubtask) yield* Effect.logInfo("session latency", { sessionID, stage: "provider-start", step, prepareMs: Math.round(latency.provider - latency.started), snapshotMs })
      const turnStream = pendingSubtask ? Stream.make(
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: commandCallID!, name: "Task", input: {
          prompt: pendingSubtask.prompt,
          description: pendingSubtask.description,
          subagent_type: pendingSubtask.agent,
        } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ) : llm
        .stream(request, {
          onRetry: (retry) =>
            Effect.gen(function* () {
              if (fallbackModel !== undefined && !fallbackState.used)
                fallbackState.consecutiveCapacityFailures = isCapacityFailure(retry.error)
                  ? fallbackState.consecutiveCapacityFailures + 1
                  : 0
              yield* events.publish(SessionEvent.Retried, {
                sessionID: session.id,
                timestamp: yield* DateTime.now,
                attempt: retry.attempt,
                maxRetries: retry.maxRetries,
                delayMs: retry.delayMs,
                error: retryError(retry.error),
              })
            }),
        })
      const providerStream = turnStream.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
              // Decide before the first yield. Once any tool input has started,
              // preserve its entire call, local execution and provider settlement.
              if (turn.yielded) return
              if (event.type !== "step-start" && !event.type.startsWith("text-") && !event.type.startsWith("reasoning-"))
                turn.sealed = true
              if (!pendingSubtask && !latency.firstEvent) {
                latency.firstEvent = true
                yield* Effect.logInfo("session latency", { sessionID, stage: "first-provider-event", step, event: event.type, elapsedMs: Math.round(performance.now() - latency.provider) })
              }
              if (!pendingSubtask && !latency.firstText && event.type === "text-delta" && event.text.length) {
                latency.firstText = true
                yield* Effect.logInfo("session latency", { sessionID, stage: "first-text", step, elapsedMs: Math.round(performance.now() - latency.provider) })
              }
              if (toolHookStopReason !== undefined || overflowFailure || fallbackFailure || publisher.hasProviderError()) return
              if (LLMEvent.is.providerError(event)) {
                if (isContextOverflowFailure(event) && !publisher.hasAssistantStarted()) {
                  overflowFailure = event
                  return
                }
                if (fallbackModel !== undefined && !fallbackState.used && isCapacityFailure(event)) {
                  fallbackState.consecutiveCapacityFailures++
                  fallbackFailure = event
                  return
                }
              }
              // A provider may close a valid tool turn with finish alone.
              if (event.type === "finish") receivedFinish = true
              // A handoff can interrupt the stream, never a partially published delta.
              yield* (handoff && !turn.sealed ? Effect.uninterruptible(publish(event)) : publish(event))
              // Invalid local arguments need a correction turn. Hosted tool errors are already handled by the provider.
              if (event.type === "tool-error" && toolMaterialization && !singleResponse && !publisher.isProviderExecuted(event.id))
                needsContinuation = true
              if (event.type !== "tool-call" || event.providerExecuted) return
              if (!toolMaterialization) {
                yield* withPublication(publisher.failUnsettledTools(singleResponse
                  ? "Workflow summary responses cannot execute tools"
                  : "Tools are disabled after the maximum agent steps"))
                return
              }
            needsContinuation = true
              const assistantMessageID = yield* publisher.assistantMessageID(event.id)
            const advertised = toolMaterialization
            yield* worktrees
              .run({ sessionID: session.id, callID: event.id, name: event.name, args: event.input }, (current) =>
                Effect.gen(function* () {
                  const locations = Option.getOrUndefined(yield* Effect.serviceOption(LocationServiceMap.Service))
                  const relocated =
                    current.location.directory !== location.directory ||
                    current.location.workspaceID !== location.workspaceID
                  if (relocated && !locations)
                    return yield* new TaskExecutionError({
                      message: "The session's isolated tool runtime is unavailable",
                    })
                  const context =
                    relocated && locations
                      ? yield* locations.contextEffect(current.location).pipe(Effect.orDie)
                      : undefined
                  const callPermission = context ? Context.get(context, PermissionV2.Service) : permissionService
                  const callHooks = hooks
                  const targetTools = context
                    ? yield* Context.get(context, ToolRegistry.Service).materializeForSession(
                        current.id,
                        PermissionV2.merge(
                          (yield* source.agents.select(agent.id)).info?.permissions ?? [],
                          yield* store.permissions(current.id),
                        ),
                      )
                    : advertised
                  const permitted = new Set(targetTools.definitions.map((definition) => definition.name))
                  const toolMaterialization = {
                    ...targetTools,
                    definitions: advertised.definitions.filter((definition) => permitted.has(definition.name)),
                  }
                  if (!toolMaterialization.definitions.some((definition) => definition.name === event.name))
                    return yield* new TaskExecutionError({
                      message: relocated
                        ? `Tool unavailable in the isolated checkout: ${event.name}`
                        : `Unknown tool: ${event.name}`,
                    })
                  return yield* Effect.gen(function* () {
              const tool = toolMaterialization.definitions.find((definition) => definition.name === event.name)
              const transcriptPath = yield* transcripts.path(session.id)
              const hookInput = {
                sessionID: session.id,
                transcriptPath,
                agentID: querySource.startsWith("agent:") ? querySource.slice("agent:".length) : undefined,
                agentType: agent.id,
                onProgress: (progress: Hook.HookProgress) => publishHookProgress(session.id, "PreToolUse", progress, event.id),
                onAsyncComplete: onToolHookAsyncComplete("PreToolUse"),
                toolName: event.name,
                toolInput: event.input,
                toolUseID: event.id,
              }
                    const preTool = yield* callHooks.preToolUse(hookInput)
              if (preTool.preventContinuation)
                toolHookStopReason ??= preTool.stopReason ?? "Execution stopped by PreToolUse hook"
              yield* publishToolHookResult("PreToolUse", preTool, false)
              if (preTool.preventContinuation) {
                needsContinuation = false
                yield* publish(
                  LLMEvent.toolResult({
                    id: event.id,
                    name: event.name,
                    result: {
                      type: "error",
                      value: preTool.stopReason ?? "Execution stopped by PreToolUse hook",
                    },
                  }),
                )
                yield* Deferred.succeed(toolHookStop, undefined)
                return
              }
              if (preTool.permissionDecision === "deny" || preTool.blockingErrors.length > 0) {
                yield* publish(
                  LLMEvent.toolResult({
                    id: event.id,
                    name: event.name,
                    result: {
                      type: "error",
                      value:
                        preTool.blockingErrors.at(-1) ??
                        preTool.permissionDecisionReason ??
                        `PreToolUse hook denied ${event.name}`,
                    },
                  }),
                )
                return
              }
              const preToolInput = preTool.updatedInput ?? event.input
              const permission = canUseTool && tool ? yield* canUseTool(tool, preToolInput) : undefined
              if (permission?.behavior === "deny") {
                yield* publish(
                  LLMEvent.toolResult({
                    id: event.id,
                    name: event.name,
                    result: { type: "error", value: permission.message },
                  }),
                )
                return
              }
              const settledInput = permission?.behavior === "allow" ? permission.updatedInput : preToolInput
              if (event.name === "workspace_read" && reads) {
                const skipped = reads.skip(settledInput)
                if (skipped) {
                  yield* publish(LLMEvent.toolResult({
                    id: event.id,
                    name: event.name,
                    result: { type: "json", value: skipped },
                  }))
                  return
                }
              }
                    if (preTool.permissionDecision === "allow" || preTool.permissionDecision === "ask")
                      yield* callPermission.setToolHookDecision?.({
                  sessionID: session.id,
                  callID: event.id,
                  behavior: preTool.permissionDecision,
                  reason: preTool.permissionDecisionReason,
                }) ?? Effect.void
                    yield* callPermission.setToolPermissionRequestHook?.({
                      sessionID: session.id,
                      callID: event.id,
                      availableTools: toolMaterialization.definitions.map((definition) => definition.name),
                      run: (request, policy) =>
                        Effect.gen(function* () {
                          const result = yield* callHooks.permissionRequest({
                      ...hookInput,
                          onProgress: (progress) => publishHookProgress(session.id, "PermissionRequest", progress, event.id),
                      onAsyncComplete: onToolHookAsyncComplete("PermissionRequest"),
                      toolInput: preToolInput,
                    })
                    yield* publishToolHookResult("PermissionRequest", result, false)
                    if (result.decision) return result.decision
                    const current = yield* getSession(session.id)
                          if (policy?.explicitAsk || current.metadata?.permissionMode !== "auto" || current.metadata.staticWorkflow !== undefined ||
                      request.action === "workflow.start" ||
                      (request.metadata?.securityCheck === true && request.action !== "bash") ||
                      preTool.permissionDecision === "ask" || event.name.startsWith("coordinator_") ||
                      (event.name === "task" && typeof preToolInput === "object" && preToolInput !== null &&
                        "subagent_type" in preToolInput && ["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"].includes(String(preToolInput.subagent_type)))) return
                          // Bash syntax warnings require review of the full command, not
                          // an unconditional manual prompt while Auto Mode is active.
                          const decision = yield* autoMode.classify({ sessionID: session.id, model, messages: yield* getContext(session.id).pipe(Effect.orDie), tool: event.name, args: preToolInput })
                    return decision ? { ...decision, source: "classifier" as const } : undefined
                        }),
                    }) ?? Effect.void
                    yield* worktrees.check({ sessionID: session.id, name: event.name, args: settledInput })
                    yield* Effect.uninterruptibleMask((restore) =>
                      restore(
                        toolMaterialization
                          .settle({
                            sessionID: session.id,
                            definitions: toolMaterialization.definitions,
                            agent: cacheSafeParams.toolUseContext.agent,
                            model: { id: ModelV2.ID.make(model.id), providerID: ProviderV2.ID.make(model.provider) },
                            assistantMessageID,
                            call: { ...event, input: settledInput },
                            skills: additionalSkills,
                            onProgress: (progress) =>
                        withPublication(
                          Effect.gen(function* () {
                            yield* events.publish(SessionEvent.Tool.Progress, {
                              sessionID: session.id,
                              timestamp: yield* DateTime.now,
                              assistantMessageID,
                              callID: event.id,
                              structured: progress.structured,
                              content: progress.content,
                            })
                          }),
                        ),
                            spawnAgent: pendingSubtask && event.id === commandCallID
                        // User-invoked command subtasks retain their foreground
                        // result boundary independently of Agent fork mode.
                        ? (spawn) => spawnAgent({ ...spawn, model: pendingSubtask.model, runInBackground: false })
                        : spawnAgent,
                            agentSource: source.agents,
                            permissionSource: source.permissions,
                            sendAgentMessage,
                            sendTeamMessage,
                            interruptSession,
                            onMonitorEvent: (notification) => SessionInput.admit(database.db, events, {
                        id: SessionMessage.ID.make(`msg_monitor_${notification.taskID}_${notification.sequence}`),
                        sessionID: session.id,
                        prompt: Prompt.make({ text: TaskNotification.render({
                          taskID: notification.taskID,
                          toolUseID: event.id,
                          summary: `Monitor event: "${notification.description}"`,
                          event: notification.text,
                        }) }),
                        delivery: "steer",
                        metadata: { origin: { kind: "task-notification" }, taskNotification: true },
                      }).pipe(Effect.asVoid),
                            onBackgroundTask: (info) => SessionInput.admit(database.db, events, {
                        provenance: SessionBackgroundTask.provenance(info, event.id),
                        id: SessionMessage.ID.make(`msg_task_notification_${info.id}`),
                        sessionID: session.id,
                        prompt: Prompt.make({ text: TaskNotification.render({
                          taskID: info.id,
                          toolUseID: event.id,
                          outputFile: typeof info.metadata?.outputFile === "string" ? info.metadata.outputFile : undefined,
                          status: info.status === "completed" ? "completed" : info.status === "cancelled" ? "killed" : "failed",
                          summary: info.type === "monitor"
                            ? `Monitor "${info.title ?? info.id}" ${info.status === "completed" ? "stream ended" : info.status === "cancelled" ? "stopped" : `script failed${info.exitCode === undefined ? "" : ` (exit ${info.exitCode})`}`}`
                            : `Background task "${info.title ?? info.id}" ${info.status === "error" ? "failed" : info.status}${info.exitCode === undefined ? "" : ` (exit code ${info.exitCode})`}`,
                          result: info.error,
                        }) }),
                        delivery: "steer",
                        metadata: { origin: { kind: "task-notification" }, taskNotification: true },
                      }).pipe(Effect.asVoid, Effect.catch((error) => Effect.logError("Failed to admit background task notification", error))),
                            isMainConversation: !observedSession.parentID && querySource === "repl_main_thread",
                            subagentPolicy: cacheSafeParams.toolUseContext.subagentPolicy,
                          })
                          .pipe(Effect.ensuring(callPermission.clearToolCall?.(session.id, event.id) ?? Effect.void)),
                      ).pipe(
                        Effect.flatMap((settlement) =>
                          Effect.gen(function* () {
                            // Hook cancellation must retain work the tool already completed.
                            const publishSettlement = publish(
                              LLMEvent.toolResult({ id: event.id, name: event.name, result: settlement.result, output: settlement.output }),
                              settlement.outputPaths ?? [],
                            )
                            if (settlement.result.type === "error") {
                              const postFailure = yield* restore(callHooks.postToolUseFailure({
                          ...hookInput,
                          onProgress: (progress) => publishHookProgress(session.id, "PostToolUseFailure", progress, event.id),
                          onAsyncComplete: onToolHookAsyncComplete("PostToolUseFailure"),
                          toolInput: settledInput,
                          error: String(settlement.result.value),
                        })).pipe(Effect.onInterrupt(() => publishSettlement))
                        if (postFailure.preventContinuation)
                          toolHookStopReason ??= postFailure.stopReason ?? "Execution stopped by PostToolUseFailure hook"
                        yield* publishSettlement
                        yield* publishToolHookResult("PostToolUseFailure", postFailure, true)
                        if (postFailure.preventContinuation) yield* Deferred.succeed(toolHookStop, undefined)
                              return
                            }
                      autoMode.recordSuccess(session.id)
                            const postTool = yield* restore(callHooks.postToolUse({
                        ...hookInput,
                        onProgress: (progress) => publishHookProgress(session.id, "PostToolUse", progress, event.id),
                        onAsyncComplete: onToolHookAsyncComplete("PostToolUse"),
                        toolInput: settledInput,
                        toolResponse: settlement.output?.structured ?? settlement.result.value,
                      })).pipe(Effect.onInterrupt(() => publishSettlement))
                      if (postTool.preventContinuation)
                        toolHookStopReason ??= postTool.stopReason ?? "Execution stopped by PostToolUse hook"
                      const output =
                        tool?.isMcp === true && postTool.updatedMCPToolOutput !== undefined
                          ? ToolOutput.make(postTool.updatedMCPToolOutput)
                          : settlement.output
                      yield* publish(
                        LLMEvent.toolResult({
                          id: event.id,
                          name: event.name,
                          result: output ? ToolOutput.toResultValue(output) : settlement.result,
                          output,
                        }),
                        settlement.outputPaths ?? [],
                      )
                      yield* publishToolHookResult("PostToolUse", postTool, true)
                      const structured = output?.structured
                      // Static planning and Dynamic Workflow both hand ownership
                      // to background work. Do not issue another provider turn to wait.
                      if (["workflow", "canvas_workflow_run", "task", "coordinator_planning", "taskoutput", "bash"].includes(event.name.toLowerCase()) && structured && typeof structured === "object" && "metadata" in structured &&
                        structured.metadata && typeof structured.metadata === "object" &&
                        "sessionTurnBoundary" in structured.metadata && structured.metadata.sessionTurnBoundary === true)
                        sessionTurnBoundary = true
                      if (postTool.preventContinuation) yield* Deferred.succeed(toolHookStop, undefined)
                          }),
                        ),
                      ),
                    )
                  }).pipe(Effect.provideContext(context ?? Context.empty()))
                }),
              )
              .pipe(
                Effect.catchTag("SessionRunner.TaskExecutionError", (error) =>
                  publish(
                    LLMEvent.toolResult({
                      id: event.id,
                      name: event.name,
                      result: { type: "error", value: error.message },
                    }),
                  ),
                ),
                FiberSet.run(toolFibers),
              )
          }),
        ),
        Effect.ensuring(withPublication(publisher.flush())),
      )

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          SessionLiveMessage.register(session.id, (messageID) =>
            withPublication(
              Effect.gen(function* () {
                if (publisher.messageID() !== messageID) return
                const latest = yield* store.message(messageID)
                if (latest?.sessionID !== session.id || latest.message.type !== "assistant") return
                return publisher.snapshot(latest.message)
              }),
            ),
          ),
        ),
        (unregister) => Effect.sync(unregister),
      )
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (turn.yielded) return continued()
          // Keep the provider owned through race cancellation and wait for its cleanup.
          const provider = yield* restore(providerStream).pipe(Effect.forkScoped)
          const completed = Effect.raceFirst(Fiber.join(provider), Deferred.await(toolHookStop))
          const stream = yield* restore(handoff ? Effect.raceFirst(completed, Deferred.await(handoff)) : completed).pipe(
            Effect.exit,
            Effect.ensuring(Fiber.interrupt(provider)),
          )
          turn.sealed = true
          // The provider's finalizer flushed all open fragments. No tools have
          // started, and the outer query and its cancellation signal stay alive.
          if (stream._tag === "Success" && turn.yielded) {
            const assistantMessageID = publisher.messageID()
            if (assistantMessageID) yield* withPublication(events.publish(SessionEvent.Step.Ended, {
              sessionID: session.id,
              timestamp: yield* DateTime.now,
              assistantMessageID,
              finish: "steered",
              usageKnown: false,
              costKnown: false,
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            }))
            return continued()
          }
          const failure =
            stream._tag === "Failure" ? Option.getOrUndefined(Cause.findErrorOption(stream.cause)) : undefined
          const llmFailure = failure instanceof LLMError ? failure : undefined
          if (
            recoverOverflow &&
            !publisher.hasAssistantStarted() &&
            isContextOverflowFailure(overflowFailure ?? failure) &&
            (yield* restore(
              recoverOverflow({
                measurement,
                sessionID: session.id,
                entries,
                prefix: prepared.inheritedMessages,
                model,
                request,
                transcriptPath: yield* transcripts.path(session.id),
                agentType: agent.id,
                availableTools: toolMaterialization?.definitions ?? [],
                availableSkills: Array.from(availableSkills.values()),
                restoreFile,
                excludedFilePaths: postCompactContext.pipe(Effect.map((context) => context.excludedFilePaths)),
                normalizeFilePath: (filename) => path.resolve(location.directory, filename),
                planFile: postCompactContext.pipe(Effect.map((context) => context.planFile)),
                planMode: postCompactContext.pipe(Effect.map((context) => context.planMode)),
                asyncAgents: postCompactContext.pipe(Effect.map((context) => context.asyncAgents)),
                agentListing: postCompactContext.pipe(Effect.map((context) => context.agentListing)),
              }),
            ))
          ) {
            PromptCacheBreak.notifyCompaction(querySource, session.id)
            latestContextRequests.delete(session.id)
            return yield* Effect.die(
              continueAfterOverflowCompaction(currentStep, taskBudgetAfterCompaction(entries, taskBudget)),
            )
          }
          if (isCapacityFailure(llmFailure)) {
            fallbackState.consecutiveCapacityFailures++
          } else if (stream._tag === "Success" && fallbackFailure === undefined) {
            fallbackState.consecutiveCapacityFailures = 0
          }
          if (
            fallbackModel !== undefined &&
            !fallbackState.used &&
            fallbackState.consecutiveCapacityFailures >= 3 &&
            (llmFailure !== undefined || fallbackFailure !== undefined) &&
            !publisher.hasProviderError()
          ) {
            const fallback = yield* models.resolve({ ...session, model: fallbackModel }, agent)
            yield* FiberSet.clear(toolFibers)
            return yield* Effect.die(continueAfterFallback(currentStep, fallbackModel, fallback, publisher.messageID()))
          }
          if (overflowFailure) yield* publish(overflowFailure)
          if (fallbackFailure) yield* publish(fallbackFailure)
          if (llmFailure && hooks.stopFailure)
            yield* hooks.stopFailure({
              sessionID: session.id,
              transcriptPath: yield* transcripts.path(session.id),
              agentType: agent.id,
              error: llmFailure.reason.message,
              lastAssistantMessage: undefined,
            })
          // A trusted completion notice must remain readable even if the model
          // emits malformed markup. Do not retry or execute tools to report it.
          if (workflowNotification && lastUser?.type === "user" && !latency.firstText &&
            (publisher.hasProviderError() || (stream._tag === "Failure" && !Cause.hasInterrupts(stream.cause)))) {
            const notice = taskNotificationSummary(lastUser.text) ?? lastUser.text
            const result = extractTag(lastUser.text, "result")
            const id = "workflow-notification-fallback"
            yield* withPublication(publisher.publish(LLMEvent.textStart({ id })))
            yield* withPublication(publisher.publish(LLMEvent.textDelta({ id,
              text: "工作流结果通知（模型未能生成说明，以下为系统记录）：\n\n" + notice +
                (result && !notice.includes(result) ? "\n\n" + result : ""),
            })))
            yield* withPublication(publisher.publish(LLMEvent.textEnd({ id })))
          }
          if (stream._tag === "Failure" && !Cause.hasInterruptsOnly(stream.cause) && !publisher.hasProviderError()) {
            const error = Cause.squash(stream.cause)
            yield* withPublication(publisher.failUnsettledTools("Provider did not return a tool result", true))
            yield* withPublication(publisher.failAssistant(
              llmFailure?.reason.message ?? `模型响应流异常，执行已停止：${error instanceof Error ? error.message : String(error)}`,
            ))
          }
          if (stream._tag === "Failure" && Cause.hasInterrupts(stream.cause)) yield* FiberSet.clear(toolFibers)
          const settled = yield* restore(Effect.raceFirst(awaitToolFibers(toolFibers), Deferred.await(toolHookStop))).pipe(Effect.exit)
          if (toolHookStopReason !== undefined) {
            yield* FiberSet.clear(toolFibers)
            yield* withPublication(publisher.failUnsettledTools(toolHookStopReason))
            if (publisher.hasActiveAssistant()) yield* withPublication(publisher.failAssistant(toolHookStopReason))
          }
          const interrupted =
            (stream._tag === "Failure" && Cause.hasInterrupts(stream.cause)) ||
            (settled._tag === "Failure" && Cause.hasInterrupts(settled.cause))
          if (interrupted) {
            yield* FiberSet.clear(toolFibers)
            yield* withPublication(publisher.failUnsettledTools("Tool execution interrupted"))
            // An interrupted request may not have received even its first event.
            // Persist its outcome too, rather than returning to idle silently.
            if (publisher.hasActiveAssistant() || !publisher.hasAssistantStarted()) {
              const stopRequested = yield* SessionRunCoordinator.StopRequested
              const stopped = stopRequested(sessionID)
              yield* withPublication(publisher.failAssistant(stopped
                ? "[Request interrupted by user]"
                : publisher.hasAssistantStarted()
                  ? "Provider turn interrupted"
                  : "模型响应返回前执行已中断，本次任务尚未确认完成。请核对最后一步结果后继续。"))
            }
          }
          if (settled._tag === "Failure" && !Cause.hasInterrupts(settled.cause)) {
            const failure = Cause.squash(settled.cause)
            const message = failure instanceof Error ? failure.message : String(failure)
            yield* withPublication(publisher.failUnsettledTools(`Tool execution failed: ${message}`))
          }
          const structuredRetries = previousStructuredCalls + structuredState.calls
          if (structuredState.provided) needsContinuation = false
          const stepSettlement = publisher.stepSettlement()
          const incompleteStream = stream._tag === "Success" && toolHookStopReason === undefined &&
            !stepSettlement && !(receivedFinish && publisher.hasAssistantStarted()) && !publisher.hasProviderError()
          if (incompleteStream)
            yield* withPublication(publisher.failAssistant("模型响应流提前结束，未收到完成状态，本次任务尚未确认完成。请核对最后一步结果后重试。"))
          const structuredFailure =
            structuredFormat !== undefined &&
            !structuredState.provided &&
            !publisher.hasProviderError() &&
            (structuredRetries >= (structuredFormat.retryCount ?? StructuredOutput.DEFAULT_MAX_RETRIES) ||
              (!needsContinuation && stepSettlement !== undefined))
          if (structuredFailure) {
            needsContinuation = false
            yield* withPublication(
              publisher.failAssistant({
                type: "structured_output",
                message: "Model did not produce structured output",
                retries: structuredRetries,
              }),
            )
          }
          if (stepSettlement && !publisher.hasProviderError() && !structuredFailure) {
            if (turnGoal?.status === "active")
              yield* goals.account(sessionID, turnGoal.createdAt, stepSettlement.tokens.input + stepSettlement.tokens.output + stepSettlement.tokens.reasoning + stepSettlement.tokens.cache.read + stepSettlement.tokens.cache.write)
            const cacheBreak = yield* Effect.promise(() =>
              PromptCacheBreak.check({
                querySource,
                trackingID: session.id,
                cacheReadTokens: stepSettlement.tokens.cache.read,
                cacheCreationTokens: stepSettlement.tokens.cache.write,
                lastAssistantTime: entries
                  .findLast((entry) => entry.message.type === "assistant")
                  ?.message.time.created.pipe(DateTime.toEpochMillis),
              }),
            )
            if (cacheBreak) yield* Effect.logDebug(cacheBreak.summary)
            // Cancellation must persist usage and settle tools without starting
            // another Git scan in this uninterruptible cleanup path.
            const endSnapshot = interrupted ? undefined : yield* snapshots.capture()
            const files =
              startSnapshot && endSnapshot
                ? yield* snapshots
                    .files({ from: startSnapshot, to: endSnapshot })
                    .pipe(Effect.catch(() => Effect.succeed(undefined)))
                : undefined
            const cost = yield* models.cost(model, stepSettlement.tokens)
            yield* withPublication(
              events.publish(SessionEvent.Step.Ended, {
                sessionID: session.id,
                timestamp: yield* DateTime.now,
                assistantMessageID: yield* publisher.startAssistant(),
                finish: stepSettlement.finish,
                cost: cost ?? 0,
                usageKnown: stepSettlement.usageKnown,
                ...(stepSettlement.usageKnown && !interrupted && measurement.basis.prefixLength > 0 ? { inputBasis: measurement.basis } : {}),
                costKnown: stepSettlement.usageKnown && cost !== undefined && Number.isFinite(cost) && cost >= 0,
                tokens: stepSettlement.tokens,
                structured: structuredState.provided ? structuredState.output : undefined,
                snapshot: endSnapshot,
                files,
              }),
            )
          }
          // Decoder/transport failures throw instead of emitting provider-error.
          // Settle pending input only after already-started local tools finish.
          if (publisher.hasProviderError() || stream._tag === "Failure")
            yield* withPublication(
              publisher.failUnsettledTools(
                "Provider stream ended before this tool call completed. The tool was not executed and made no changes. Retry using smaller, independently verifiable batches.",
              ),
            )
          if (stream._tag === "Success" && !publisher.hasProviderError())
            yield* withPublication(publisher.failUnsettledTools("Provider did not return a tool result", true))
          if (stream._tag === "Failure") return yield* Effect.failCause(stream.cause)
          if (settled._tag === "Failure" && Cause.hasInterrupts(settled.cause))
            return yield* Effect.failCause(settled.cause)
          return {
            needsContinuation: toolHookStopReason === undefined && !singleResponse && !sessionTurnBoundary && !publisher.hasProviderError() && !incompleteStream && needsContinuation,
            blocked: toolHookStopReason !== undefined,
            sessionTurnBoundary: singleResponse || sessionTurnBoundary,
            finish: structuredFailure || publisher.hasProviderError() || incompleteStream ? undefined : stepSettlement?.finish,
            promoted: promoted > 0,
            step: currentStep,
            maxTurns: agent.info?.steps,
            taskBudget,
            inputIDs: promotedInputs.map((input) => input.id),
            assistantMessageID: publisher.messageID(),
            failed: structuredFailure || publisher.hasProviderError() || incompleteStream,
          }
        }),
      )
    }, Effect.scoped)

    const runAfterOverflowCompaction: RunTurn = Effect.fnUntraced(
      function* (
        sessionID,
        promotion,
        step,
        querySource,
        maxOutputTokensOverride,
        taskBudget,
        skipCacheWrite,
        cacheSafeParams,
        canUseTool,
        fallbackModel,
        fallbackState,
      ) {
        return yield* runTurnAttempt(
          sessionID,
          promotion,
          step,
          querySource,
          maxOutputTokensOverride,
          taskBudget,
          skipCacheWrite,
          cacheSafeParams,
          canUseTool,
          fallbackModel,
          fallbackState,
        ).pipe(
          Effect.catchDefect(
            Effect.fnUntraced(function* (defect) {
              if (!(defect instanceof TurnTransitionError)) return yield* Effect.die(defect)
              if (
                defect.transition._tag === "ContinueAfterOverflowCompaction" ||
                defect.transition._tag === "ContinueAfterCompaction"
              ) {
                instructionsLoadedSessions.delete(sessionID)
                instructionsLoadedReasons.set(sessionID, "compact")
              }
              if (defect.transition._tag === "ContinueAfterOverflowCompaction")
                return yield* Effect.die("Post-compaction provider attempt cannot recover another overflow")
              const nextCacheSafeParams =
                defect.transition._tag === "ContinueAfterFallback"
                  ? yield* applyFallback(sessionID, defect.transition, cacheSafeParams, fallbackState)
                  : cacheSafeParams
              yield* Effect.yieldNow
              return yield* runAfterOverflowCompaction(
                sessionID,
                undefined,
                defect.transition.step,
                querySource,
                maxOutputTokensOverride,
                defect.transition._tag === "ContinueAfterCompaction" ? defect.transition.taskBudget : taskBudget,
                skipCacheWrite,
                nextCacheSafeParams,
                canUseTool,
                fallbackModel,
                fallbackState,
              )
            }),
          ),
        )
      },
    )

    const runTurn: RunTurn = Effect.fnUntraced(
      function* (
        sessionID,
        promotion,
        step,
        querySource,
        maxOutputTokensOverride,
        taskBudget,
        skipCacheWrite,
        cacheSafeParams,
        canUseTool,
        fallbackModel,
        fallbackState,
      ) {
        return yield* runTurnAttempt(
          sessionID,
          promotion,
          step,
          querySource,
          maxOutputTokensOverride,
          taskBudget,
          skipCacheWrite,
          cacheSafeParams,
          canUseTool,
          fallbackModel,
          fallbackState,
          compaction.compactAfterOverflow,
        ).pipe(
          Effect.catchDefect(
            Effect.fnUntraced(function* (defect) {
              if (!(defect instanceof TurnTransitionError)) return yield* Effect.die(defect)
              if (
                defect.transition._tag === "ContinueAfterOverflowCompaction" ||
                defect.transition._tag === "ContinueAfterCompaction"
              ) {
                instructionsLoadedSessions.delete(sessionID)
                instructionsLoadedReasons.set(sessionID, "compact")
              }
              yield* Effect.yieldNow
              const nextCacheSafeParams =
                defect.transition._tag === "ContinueAfterFallback"
                  ? yield* applyFallback(sessionID, defect.transition, cacheSafeParams, fallbackState)
                  : cacheSafeParams
              if (defect.transition._tag === "ContinueAfterOverflowCompaction")
                return yield* runAfterOverflowCompaction(
                  sessionID,
                  undefined,
                  defect.transition.step,
                  querySource,
                  maxOutputTokensOverride,
                  defect.transition.taskBudget,
                  skipCacheWrite,
                  nextCacheSafeParams,
                  canUseTool,
                  fallbackModel,
                  fallbackState,
                )
              return yield* runTurn(
                sessionID,
                undefined,
                defect.transition.step,
                querySource,
                maxOutputTokensOverride,
                defect.transition._tag === "ContinueAfterCompaction" ? defect.transition.taskBudget : taskBudget,
                skipCacheWrite,
                nextCacheSafeParams,
                canUseTool,
                fallbackModel,
                fallbackState,
              )
            }),
          ),
        )
      },
    )

    const completionHookEvaluators = (
      sessionID: SessionSchema.ID,
      context: ReadonlyArray<SessionMessage.Message>,
      forkPrefix: ReadonlyArray<Message>,
    ): Pick<Hook.StopInput, "evaluatePrompt" | "evaluateAgent"> => ({
      evaluatePrompt: ({ prompt, model, signal }) =>
        Effect.gen(function* () {
          const session = yield* getSession(sessionID)
                  const hookModel = yield* models.resolveHook(session, model)
          const cached = latestCacheSafeParams.get(sessionID)
          const agent = yield* selectAgent(cached?.toolUseContext.agent ?? session.agent)
                  const materialization =
                    cached?.toolUseContext.toolMaterialization ??
                    (yield* tools.materializeForSession(
                      session.id,
                      PermissionV2.merge(agent.info?.permissions ?? [], yield* store.permissions(session.id)),
                    ))
          if (signal.aborted) return yield* Effect.interrupt
                  const response = yield* llm.generate(
                    LLM.request({
                      model: hookModel,
                      querySource: "hook_prompt",
                      thinking: { type: "disabled" },
                      system: [SystemPart.make(PROMPT_HOOK_SYSTEM)],
                      messages: ComputerScreenshots.retain([...forkPrefix, ...toLLMMessages(context, hookModel), Message.user(prompt)]),
                      tools: materialization.definitions,
                      responseFormat: { type: "json", schema: PROMPT_HOOK_RESPONSE_SCHEMA },
                    }),
                  )
                  const failure = response.events.find(LLMEvent.is.providerError)
                  if (failure) return yield* Effect.fail(new Error(failure.message))
                  return response.text
        }),
      evaluateAgent: ({ prompt, model, signal, transcriptPath }) =>
        Effect.gen(function* () {
          if (signal.aborted) return yield* Effect.interrupt
          const source = yield* agentSources
        const parent = yield* getSession(sessionID)
                  const hookModel = yield* models.resolveHook(parent, model)
          const cached =
            latestCacheSafeParams.get(sessionID) ?? (yield* prepareCacheSafeParams(sessionID)).cacheSafeParams
          const agent = yield* selectAgent(cached.toolUseContext.agent)
                  const parentPermissions = PermissionV2.merge(
                    agent.info?.permissions ?? [],
                    yield* store.permissions(parent.id),
                  )
                  const materialization =
                    cached.toolUseContext.toolMaterialization ??
                    (yield* tools.materializeForSession(parent.id, parentPermissions))
                  let structuredOutput: Hook.Response | undefined
                  const definitions = [
                    ...materialization.definitions.filter(
                      (definition) =>
                        definition.name !== AGENT_HOOK_OUTPUT_TOOL && !AGENT_HOOK_DISALLOWED_TOOLS.has(definition.name),
                    ),
                    new ToolDefinition({
                      name: AGENT_HOOK_OUTPUT_TOOL,
                      description:
                        "Use this tool to return your verification result. You MUST call this tool exactly once at the end of your response.",
                      inputSchema: {
                        type: "object",
                        properties: {
                          ok: { type: "boolean", description: "Whether the condition was met" },
                          reason: { type: "string", description: "Reason, if the condition was not met" },
                        },
                        required: ["ok"],
                        additionalProperties: false,
                      },
                    }),
                  ]
                  const hookMaterialization: ToolRegistry.Materialization = {
                    definitions,
                    settle: (settlement) => {
                      if (settlement.call.name !== AGENT_HOOK_OUTPUT_TOOL)
                        return materialization.settle({ ...settlement, definitions })
                      const response = Option.getOrUndefined(decodeHookResponse(settlement.call.input))
                      if (!response)
                        return Effect.succeed({
                          result: { type: "error", value: "Invalid StructuredOutput hook response" },
                        })
                      structuredOutput = response
                      return Effect.succeed({
                        result: { type: "text", value: "Structured output provided successfully" },
                        output: { structured: response, content: [] },
                      })
                    },
                  }
          const permissions: PermissionV2.Ruleset = [
                    { action: "*", resource: "*", effect: "deny" },
                    ...parentPermissions.map((rule) =>
                      rule.effect === "ask" ? { ...rule, effect: "deny" as const } : rule,
                    ),
                    {
                      action: "external_directory",
                      resource: slash(path.join(path.dirname(transcriptPath), "*")),
                      effect: "allow",
                    },
                    { action: "read", resource: slash(transcriptPath), effect: "allow" },
                  ]
          yield* SessionFork.run(
                    {
                      parent,
                      prompt: Prompt.make({ text: prompt }),
                      cacheSafeParams: {
                        systemPrompt: [SystemPart.make(agentHookSystem(transcriptPath))],
                        userContext: {},
                        systemContext: {},
                        toolUseContext: {
                          ...cached.toolUseContext,
                          agent: agent.id,
                          model: hookModel,
                          toolMaterialization: hookMaterialization,
                          thinking: { type: "disabled" },
                          effort: undefined,
                        },
                        forkContextMessages: [],
                      },
                      querySource: "hook_agent",
                      forkLabel: "Agent hook",
                      agent: agent.id,
                      permissions,
                      maxTurns: AGENT_HOOK_MAX_TURNS,
                      shouldStop: () => structuredOutput !== undefined,
                      onStop: () => (structuredOutput === undefined ? AGENT_HOOK_ENFORCEMENT : undefined),
                      runStopHooks: false,
                    },
                    { query, releaseCacheSafeParams },
                  ).pipe(
            Effect.provideService(AgentV2.Service, source.agents),
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provideService(Hook.Service, hooks),
            Effect.provideService(Location.Service, location),
            Effect.provideService(SessionStore.Service, store),
          )
          if (signal.aborted) return yield* Effect.interrupt
                  return structuredOutput
        }),
    })

    const query: (input: QueryParams) => Effect.Effect<QueryResult, RunError> = Effect.fn("SessionRunner.query")(
      function* (input: QueryParams) {
                  const session = yield* getSession(input.sessionID)
        if (
          !session.parentID &&
          session.metadata?.staticWorkflow === undefined &&
          session.metadata?.dynamicWorkflow === undefined &&
          (yield* teams.runtimeClosed(session.id))
        )
          return { reason: "no-input" as const, inputIDs: [], messages: [], text: "" }
      const hasSteer = yield* SessionInput.hasPending(db, input.sessionID, "steer")
      const hasQueue = hasSteer ? false : yield* SessionInput.hasPending(db, input.sessionID, "queue")
      const pending = hasSteer
        ? yield* SessionInput.nextPending(db, input.sessionID, "steer")
        : hasQueue
          ? yield* SessionInput.nextPending(db, input.sessionID, "queue")
          : undefined
      const scheduleTitle = Effect.gen(function* () {
        if (!pending || !titleEligibleSessions.has(input.sessionID) || !isSessionTitlePrompt(pending.prompt.text)) return
        titlePendingPrompts.set(input.sessionID, pending.prompt.text)
        if (!titleGenerationSessions.has(input.sessionID)) {
          titleGenerationSessions.add(input.sessionID)
          yield* Effect.gen(function* () {
            while (titlePendingPrompts.has(input.sessionID)) {
              const text = titlePendingPrompts.get(input.sessionID)!
              titlePendingPrompts.delete(input.sessionID)
              const done = yield* generateSessionTitle({
                sessionID: input.sessionID,
                text,
                llm,
                models,
                store,
                events,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("session title generation failed", { sessionID: input.sessionID, cause }).pipe(Effect.as(false)),
                ),
              )
              if (done) {
                titleEligibleSessions.delete(input.sessionID)
                titlePendingPrompts.delete(input.sessionID)
                return
              }
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => titleGenerationSessions.delete(input.sessionID))),
            forkMaintenance(input.sessionID),
          )
        }
      })
      const validateFallbackModel = Effect.fn("SessionRunner.validateFallbackModel")(function* (
        fallbackModel: ModelV2.Ref | undefined,
      ) {
        if (fallbackModel === undefined) return
        const selected = (yield* getSession(input.sessionID)).model
        if (
          selected?.providerID === fallbackModel.providerID &&
          selected.id === fallbackModel.id &&
          (selected.variant ?? "default") === (fallbackModel.variant ?? "default")
        )
          return yield* new SessionRunnerModel.InvalidFallbackModelError({
            providerID: fallbackModel.providerID,
            modelID: fallbackModel.id,
          })
      })
      const execution = pending?.prompt.execution
      let fallbackModel = input.fallbackModel ?? execution?.fallbackModel
      let maxTurns = input.maxTurns ?? execution?.maxTurns
      let maxBudgetUsd = input.maxBudgetUsd ?? execution?.maxBudgetUsd
        yield* validateFallbackModel(fallbackModel)
        if (!input.force && !hasSteer && !hasQueue)
          return { reason: "no-input" as const, inputIDs: [], messages: [], text: "" }
      yield* failInterruptedTools(input.sessionID)
      let promotion: SessionInput.Delivery | undefined = hasSteer ? "steer" : hasQueue ? "queue" : undefined
      let shouldRun = input.force || hasSteer || hasQueue
      let turnCount = 0
      let taskBudget =
        input.taskBudget ?? (execution?.taskBudget === undefined ? undefined : { total: execution.taskBudget })
      let stopHookActive = false
      const fallbackState: FallbackState = { consecutiveCapacityFailures: 0, used: false }
      let initialCost = (yield* getSession(input.sessionID)).cost
      const forkPrefix = input.cacheSafeParams?.forkContextMessages ?? []
      const inputSequence = yield* EventV2.latestSequence(db, input.sessionID)
        const emittedMessageIDs = new Set(input.onMessage
        ? (yield* getContext(input.sessionID)).map((message) => message.id)
        : [])
      const inputIDs = new Set<SessionMessage.ID>()
      const messages = new Map<SessionMessage.ID, SessionMessage.Message>()
      let assistantMessageID: SessionMessage.ID | undefined
      let reason: QueryResult["reason"] = "empty"
        const outcome = Effect.fnUntraced(function* (): Effect.fn.Return<QueryResult> {
        // Overflow compaction retries can replace a runTurn result after it promoted inputs.
        // Read the durable promotion boundary so those inputs remain attributed to this query.
        const promoted = yield* db.select({ id: SessionInputTable.id }).from(SessionInputTable)
          .where(and(eq(SessionInputTable.session_id, input.sessionID), gt(SessionInputTable.promoted_seq, inputSequence)))
          .orderBy(asc(SessionInputTable.promoted_seq), asc(SessionInputTable.admitted_seq)).all().pipe(Effect.orDie)
        promoted.forEach((row) => inputIDs.add(SessionMessage.ID.make(row.id)))
        const assistant = assistantMessageID === undefined ? undefined : messages.get(assistantMessageID)
        const text = assistant?.type === "assistant"
          ? assistant.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
          : ""
        return {
          reason: reason !== "completed" ? reason
            : !text.trim() ? "empty"
              : assistant?.type !== "assistant" || assistant.error || assistant.finish !== "stop" ||
                  assistant.content.some((part) => part.type === "tool") ? "failed" : "completed",
          inputIDs: Array.from(inputIDs),
          assistantMessageID,
          messages: Array.from(messages.values()),
          text,
          ...(assistant?.type === "assistant" && assistant.error ? { error: assistant.error.message } : {}),
        }
      })
        while (shouldRun) {
        let needsContinuation = true
        let completedNormally = false
        let step = 1
        let maxOutputTokensRecoveryCount = 0
          while (needsContinuation) {
          const current = yield* getSession(input.sessionID)
          const workflow = current.metadata?.dynamicWorkflow
          const budget = workflow && typeof workflow === "object" && "outputTokenBudget" in workflow ? workflow.outputTokenBudget : undefined
          const remaining = typeof budget === "number" && Number.isFinite(budget) && budget > 0
            ? Math.max(0, Math.floor(budget) - current.tokens.output - current.tokens.reasoning)
            : undefined
          if (remaining === 0) {
            const last = (yield* getContext(input.sessionID)).findLast((message) => message.type === "assistant")
            if (last && !last.error && last.finish !== "stop") {
              yield* events.publish(SessionEvent.Step.Failed, {
              sessionID: input.sessionID,
              assistantMessageID: last.id,
              timestamp: yield* DateTime.now,
              error: {
                type: "unknown",
                message: `Workflow agent output token budget exhausted (${budget} tokens) before completing its response.`,
              },
              })
              // outcome() reads this map, not the database. Return the newly
              // persisted budget diagnosis instead of the prior tool fragment.
              const updated = yield* store.message(last.id)
              if (updated?.sessionID === input.sessionID) {
                assistantMessageID = last.id
                messages.set(last.id, updated.message)
              }
            }
            reason = "output-limit"
            return yield* outcome()
          }
            const locations = Option.getOrUndefined(yield* Effect.serviceOption(LocationServiceMap.Service))
            const relocated =
              current.location.directory !== location.directory || current.location.workspaceID !== location.workspaceID
            const destinationContext =
              relocated && locations ? yield* locations.contextEffect(current.location).pipe(Effect.orDie) : undefined
            const destination = destinationContext ? Context.get(destinationContext, Service) : undefined
            if (relocated && !destination?.runTurn)
              return yield* new TaskExecutionError({ message: "The session's new checkout has no execution runtime" })
            const source = yield* agentSources
            const result = yield* (destination?.runTurn ?? runTurn)(
              input.sessionID,
              promotion,
              step,
              input.querySource,
              remaining === undefined ? input.maxOutputTokensOverride : Math.min(remaining, input.maxOutputTokensOverride ?? remaining),
              taskBudget,
              input.skipCacheWrite,
              fallbackState.used
              ? (latestCacheSafeParams.get(input.sessionID) ?? input.cacheSafeParams)
              : input.cacheSafeParams,
              input.canUseTool,
              fallbackModel,
              fallbackState,
            ).pipe(
              Effect.provideContext(destinationContext ?? Context.empty()),
              Effect.provideService(AgentSources, source),
            )
          taskBudget = result.taskBudget
          completedNormally = !result.sessionTurnBoundary && result.finish === "stop"
          result.inputIDs.forEach((id) => inputIDs.add(id))
          assistantMessageID = result.assistantMessageID
          reason = result.failed ? "failed"
            : result.blocked ? "blocked"
              : result.finish === "stop" ? "completed"
                : result.finish === "length" ? "output-limit" : "empty"
          if (result.assistantMessageID !== undefined) {
            const message = yield* store.message(result.assistantMessageID)
            if (message?.sessionID === input.sessionID) messages.set(message.message.id, message.message)
          }
          if (input.onMessage) {
            for (const message of yield* getContext(input.sessionID)) {
              if (emittedMessageIDs.has(message.id)) continue
              emittedMessageIDs.add(message.id)
              yield* input.onMessage(message)
            }
          }
          if (result.blocked) {
            completedNormally = false
            yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
            return yield* outcome()
          }
            if (result.finish !== undefined && input.querySource === "repl_main_thread") {
              yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
              const cacheSafeParams = latestCacheSafeParams.get(input.sessionID)
              if (cacheSafeParams)
                yield* sessionMemoryMaintenance
                .extract({
                  parent: yield* getSession(input.sessionID),
                  messages: yield* getContext(input.sessionID),
                  cacheSafeParams,
                  runner: { query: legacyQuery, releaseCacheSafeParams },
                })
                .pipe(forkMaintenance(input.sessionID))
            }
          if (input.shouldStop?.()) {
            yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
            reason = "stopped"
            return yield* outcome()
          }
          const recoverMaxOutputTokens =
            !result.sessionTurnBoundary &&
            !result.needsContinuation &&
            result.finish === "length" &&
            maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT
          // Output-length recovery is an in-turn retry in Claude's loop; it
          // must not consume the agentic turn allowance.
          if (!recoverMaxOutputTokens) turnCount++
          if (result.promoted || result.needsContinuation) maxOutputTokensRecoveryCount = 0
          if (recoverMaxOutputTokens) {
            maxOutputTokensRecoveryCount++
            yield* events.publish(SessionEvent.Synthetic, {
              sessionID: input.sessionID,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              text: MAX_OUTPUT_TOKENS_RECOVERY_PROMPT,
            })
          }
          needsContinuation = result.needsContinuation || recoverMaxOutputTokens
            if (needsContinuation) stopHookActive = false
          step = result.step + 1
          promotion = "steer"
          const agentMaxTurnsReached =
            result.needsContinuation && result.maxTurns !== undefined && result.step >= result.maxTurns
              ? { maxTurns: result.maxTurns, turnCount: result.step + 1 }
              : undefined
          const inputMaxTurnsExhausted = !recoverMaxOutputTokens && maxTurns !== undefined && turnCount >= maxTurns
          const spent = (yield* getSession(input.sessionID)).cost - initialCost
          const maxBudgetReached = maxBudgetUsd !== undefined && spent >= maxBudgetUsd
          if (maxBudgetReached) {
            completedNormally = false
            reason = "max-budget"
            yield* events.publish(SessionEvent.Synthetic, {
              sessionID: input.sessionID,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              text: "",
              metadata: { modelVisible: false, maxBudgetUsd, spent },
            })
            break
          }
          if (!agentMaxTurnsReached && !needsContinuation)
            needsContinuation = yield* SessionInput.hasPending(db, input.sessionID, "steer")
          if (!result.sessionTurnBoundary && !agentMaxTurnsReached && !needsContinuation && result.finish !== undefined) {
            const continuation = input.onStop?.()
            if (continuation) {
              yield* events.publish(SessionEvent.Synthetic, {
                sessionID: input.sessionID,
                messageID: SessionMessage.ID.create(),
                timestamp: yield* DateTime.now,
                text: continuation,
              })
              needsContinuation = true
            }
          }
          const maxTurnsReached =
            agentMaxTurnsReached ??
            (inputMaxTurnsExhausted && needsContinuation && maxTurns !== undefined
              ? { maxTurns, turnCount: turnCount + 1 }
              : undefined)
          if (maxTurnsReached) {
            completedNormally = false
            reason = "max-turns"
            yield* events.publish(SessionEvent.Synthetic, {
              sessionID: input.sessionID,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              text: "",
              metadata: { modelVisible: false, maxTurnsReached },
            })
            needsContinuation = false
          }
            if (needsContinuation) stopHookActive = false
            if (
              !maxTurnsReached &&
            !inputMaxTurnsExhausted &&
            !needsContinuation &&
            result.finish !== undefined &&
            input.querySource === "repl_main_thread"
            ) {
              yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
              const parent = yield* getSession(input.sessionID)
              const cacheSafeParams = latestCacheSafeParams.get(input.sessionID)
              if (cacheSafeParams)
                yield* memoryMaintenance
                .extract({
                  parent,
                  messages: yield* getContext(input.sessionID),
                  cacheSafeParams,
                  runner: { query: legacyQuery, releaseCacheSafeParams },
                })
                .pipe(forkMaintenance(input.sessionID, true))
              if (cacheSafeParams)
                yield* autoDreamMaintenance
                .run({ parent, cacheSafeParams, runner: { query: legacyQuery, releaseCacheSafeParams } })
                .pipe(forkMaintenance(input.sessionID))
            }
            if (
              !maxTurnsReached &&
            !inputMaxTurnsExhausted &&
            !needsContinuation &&
            result.finish !== undefined &&
            !result.sessionTurnBoundary &&
            input.runStopHooks !== false &&
            hooks.hasStop
            ) {
            const context = yield* getContext(input.sessionID)
            const assistant = context.findLast((message) => message.type === "assistant")
            const transcriptPath = yield* transcripts.path(input.sessionID)
              const hookResult = yield* hooks.stop({
                sessionID: input.sessionID,
                stopHookActive,
                transcriptPath,
                messages: context,
                lastAssistantMessage:
                assistant?.type === "assistant"
                  ? assistant.content
                      .flatMap((part) => (part.type === "text" ? [part.text] : []))
                      .join("\n")
                      .trim() || undefined
                  : undefined,
                ...completionHookEvaluators(input.sessionID, context, forkPrefix),
                onProgress: (progress) => publishHookProgress(input.sessionID, "Stop", progress),
                onAsyncComplete: (completion) =>
                Effect.gen(function* () {
                  yield* publishHookExecution(input.sessionID, "Stop", completion.execution)
                  if (!completion.asyncRewake && completion.execution.systemMessage)
                    yield* events.publish(SessionEvent.Synthetic, {
                      sessionID: input.sessionID,
                      messageID: SessionMessage.ID.create(),
                      timestamp: yield* DateTime.now,
                      text: `<system-reminder>\n${completion.execution.systemMessage}\n</system-reminder>`,
                      metadata: {
                        modelVisible: true,
                        hook: { event: "Stop", outcome: completion.execution.outcome, async: true },
                      },
                    })
                  if (!completion.asyncRewake && completion.execution.additionalContext)
                    yield* events.publish(SessionEvent.Synthetic, {
                      sessionID: input.sessionID,
                      messageID: SessionMessage.ID.create(),
                      timestamp: yield* DateTime.now,
                      text: `<system-reminder>\n${completion.execution.additionalContext}\n</system-reminder>`,
                      metadata: {
                        modelVisible: true,
                        hook: { event: "Stop", outcome: completion.execution.outcome, async: true },
                      },
                    })
                  if (completion.rewake)
                    yield* SessionInput.admit(db, events, {
                      id: SessionMessage.ID.create(),
                      sessionID: input.sessionID,
                      prompt: Prompt.make({ text: `<system-reminder>\n${completion.rewake}\n</system-reminder>` }),
                      delivery: "steer",
                      metadata: { hookAsyncRewake: true },
                    })
                }),
              })
            for (const execution of hookResult.executions) {
              yield* publishHookExecution(input.sessionID, "Stop", execution)
            }
            if (hookResult.preventContinuation) {
              yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
              reason = "blocked"
              return yield* outcome()
            }
            for (const blockingError of hookResult.blockingErrors) {
              yield* events.publish(SessionEvent.Synthetic, {
                sessionID: input.sessionID,
                messageID: SessionMessage.ID.create(),
                timestamp: yield* DateTime.now,
                text: `Stop hook feedback:\n${blockingError}`,
                metadata: {
                  hook: { event: "Stop", outcome: "blocking" },
                  modelVisible: true,
                },
              })
            }
            if (hookResult.blockingErrors.length > 0) {
              needsContinuation = true
              stopHookActive = true
            } else {
              stopHookActive = false
            }
            }
          }
        const pendingGoalSession = yield* getSession(input.sessionID)
        if (completedNormally && input.querySource === "repl_main_thread" && !pendingGoalSession.parentID &&
          pendingGoalSession.agent !== "plan" && pendingGoalSession.metadata?.permissionMode !== "plan" &&
          !(yield* SessionInput.hasPending(db, input.sessionID, "steer")) &&
          !(yield* SessionInput.hasPending(db, input.sessionID, "queue"))) {
          const continuation = yield* goals.continuation(input.sessionID)
          if (continuation) yield* SessionInput.admit(db, events, {
            id: SessionMessage.ID.create(), sessionID: input.sessionID,
            prompt: Prompt.make({ text: continuation }), delivery: "queue",
            metadata: { goalContinuation: true },
          })
        }
        const queued = yield* SessionInput.nextPending(db, input.sessionID, "queue")
        if (!queued) {
          yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
          // A title can use the same account. Give tool continuations, Stop
          // feedback and queued user input the first chance to finish.
          if (completedNormally && input.querySource === "repl_main_thread") yield* scheduleTitle
          return yield* outcome()
        }
        const execution = queued.prompt.execution
        fallbackModel = input.fallbackModel ?? execution?.fallbackModel
        maxTurns = input.maxTurns ?? execution?.maxTurns
        maxBudgetUsd = input.maxBudgetUsd ?? execution?.maxBudgetUsd
        taskBudget =
          input.taskBudget ?? (execution?.taskBudget === undefined ? undefined : { total: execution.taskBudget })
          yield* validateFallbackModel(fallbackModel)
          fallbackState.consecutiveCapacityFailures = 0
        fallbackState.used = false
        initialCost = (yield* getSession(input.sessionID)).cost
        turnCount = 0
        shouldRun = true
        promotion = "queue"
        }
        yield* refreshCacheSafeParams(input.sessionID, forkPrefix)
        return yield* outcome()
      },
      (effect, input) =>
        Effect.acquireUseRelease(
          worktrees.enter(input.sessionID),
          () =>
            input.agentSource || input.permissionSource || input.hookSource
              ? effect.pipe(
                  Effect.provideService(AgentSources, {
                    agents: input.agentSource,
                    permissions: input.permissionSource,
                    hooks: input.hookSource,
                  }),
                )
              : effect,
          () => worktrees.leave(input.sessionID).pipe(Effect.orDie),
        ).pipe(
          MCPTools.withQuerySignal,
          Effect.scoped,
        ),
    )

    const legacyQuery = (input: QueryParams) => query(input).pipe(Effect.asVoid)

    const cacheSafeParams = Effect.fn("SessionRunner.cacheSafeParams")(function* (sessionID: SessionSchema.ID) {
      const cached = latestCacheSafeParams.get(sessionID)
      if (cached) return cached
      const prepared = yield* prepareCacheSafeParams(sessionID)
      latestCacheSafeParams.set(sessionID, prepared.cacheSafeParams)
      return prepared.cacheSafeParams
    })
    const contextRequest = (sessionID: SessionSchema.ID) => Effect.sync(() => latestContextRequests.get(sessionID))
    const releaseCacheSafeParams = (sessionID: SessionSchema.ID) =>
      Effect.sync(() => {
        latestCacheSafeParams.delete(sessionID)
        latestContextRequests.delete(sessionID)
        instructionsLoadedSessions.delete(sessionID)
        instructionsLoadedReasons.delete(sessionID)
      }).pipe(Effect.andThen(mcpTools.release?.(sessionID) ?? Effect.void))

    const unsubscribeHistory = yield* events.listen((event) => {
      if (!(Schema.is(SessionEvent.RevertEvent.Staged)(event) || Schema.is(SessionEvent.RevertEvent.Cleared)(event) ||
        Schema.is(SessionEvent.RevertEvent.Committed)(event) ||
        (Schema.is(SessionEvent.Prompted)(event) && event.data.revertRevision !== undefined))) return Effect.void
      return sessionMemoryMaintenance.resetLastSummarizedMessageID(event.data.sessionID)
        .pipe(Effect.andThen(releaseCacheSafeParams(event.data.sessionID)))
    })
    yield* Effect.addFinalizer(() => unsubscribeHistory)

    const evaluateSubagentStop = (
      input: Hook.SubagentStopInput,
      execute: NonNullable<Hook.Interface["subagentStop"]>,
    ) =>
      Effect.gen(function* () {
        const context = input.messages ?? (yield* getContext(input.sessionID).pipe(Effect.orDie))
        const result = yield* execute({
          ...input,
          ...completionHookEvaluators(
            input.sessionID,
            context,
            latestCacheSafeParams.get(input.sessionID)?.forkContextMessages ?? [],
          ),
          onProgress: (progress) => publishHookProgress(input.sessionID, "SubagentStop", progress),
        })
        for (const execution of result.executions)
          yield* publishHookExecution(input.sessionID, "SubagentStop", execution)
        return result
      })

    // Task lifetimes belong to this Location, even when their first call comes
    // from a short-lived provider turn. Preserve its services and Scope here.
    const taskContext = yield* Effect.context<
      Effect.Services<ReturnType<typeof OrdinaryTask.make>> |
      Effect.Services<ReturnType<typeof TeamTask.make>> |
      Effect.Services<typeof SessionFork.makeIsolatedRunner>
    >()
    // Cache the Location-owned initialization fiber, not the first caller's
    // interruptible result. Cancelling that caller must not poison later Tasks.
    const isolatedFork = yield* Effect.cached(SessionFork.makeIsolatedRunner.pipe(
      Effect.provide(taskContext), Effect.forkIn(layerScope),
    )).pipe(Effect.map((start) => start.pipe(Effect.flatMap(Fiber.join))))
    const ordinaryTasks = yield* Effect.cached(Effect.gen(function* () {
      const { OrdinaryTask } = yield* Effect.promise(() => import("../ordinary-task"))
      return yield* OrdinaryTask.make({ query, releaseCacheSafeParams, evaluateSubagentStop })
    }).pipe(Effect.provide(taskContext), Effect.forkIn(layerScope)))
      .pipe(Effect.map((start) => start.pipe(Effect.flatMap(Fiber.join))))
    const teamTasks = yield* Effect.cached(Effect.gen(function* () {
      const { TeamTask } = yield* Effect.promise(() => import("../team-task"))
      return yield* TeamTask.make({ query, cacheSafeParams, releaseCacheSafeParams, evaluateSubagentStop })
    }).pipe(Effect.provide(taskContext), Effect.forkIn(layerScope)))
      .pipe(Effect.map((start) => start.pipe(Effect.flatMap(Fiber.join))))

    const messageTask: NonNullable<Tool.Context["sendAgentMessage"]> = (input) =>
      Effect.gen(function* () {
      const execution = yield* Effect.serviceOption(SessionExecution.Service)
        if (Option.isNone(execution))
          return yield* new TaskExecutionError({ message: "Agent execution is unavailable" })
        yield* AgentMessage.validateSender(db, input.sender)
        const target = yield* AgentMessage.resolve(db, input.sender.sessionID, input.targetSessionID)
        if (
          !target.task ||
          target.owner.location.directory !== location.directory ||
          target.owner.location.workspaceID !== location.workspaceID
        )
          return yield* new TaskExecutionError({
            message: "Agent message must execute at its owning session's location",
          })
        if (!permissionService.taskAuthorization)
          return yield* new TaskExecutionError({ message: "Agent task authorization is unavailable" })
        const childAgent = AgentV2.ID.make(target.task.agent)
        const ownerAgent = AgentV2.ID.make(target.task.parentAgent ?? target.owner.agent ?? "general")
        const authorization = yield* permissionService.taskAuthorization({
          sessionID: target.owner.id, parentAgent: ownerAgent, childAgent, childSessionID: target.target.id,
        })
        const source = {
          parentSessionID: target.owner.id,
          ...(input.sender.sessionID === target.owner.id ? {} : { senderSessionID: input.sender.sessionID }),
          assistantMessageID: input.sender.assistantMessageID,
          toolCallID: input.sender.toolCallID,
        }
        const receipt = yield* SessionAgentTask.findSource(db, source)
        if (receipt) {
          if (receipt.childID !== target.target.id)
            return yield* new TaskExecutionError({ message: "This message was already sent to a different agent" })
          const accepted = yield* SessionAgentTask.admit(db, events, {
            source, taskID: receipt.taskID, prompt: Prompt.make({ text: input.message }), delivery: "steer", guard: authorization,
          })
          return {
            status: accepted.task.outcome ? "delivered" as const : "queued" as const,
            agentId: receipt.childID, inputID: receipt.inputID, taskID: receipt.taskID,
          }
        }
        if (target.task.outcome?.status === "cancelled" && target.task.outcome.cancellationSource !== "agent")
          return yield* new TaskExecutionError({ message: `Agent "${target.task.name}" was cancelled. It must be resumed by the user before receiving new agent messages.` })
        // A message is an explicit resume request. Only abandon an old process's
        // unfinished observation when no live session or job owns that execution.
        const live = yield* backgroundJobs.get(target.task.taskID)
        if (target.task.state !== "settled" && !live &&
          !(yield* execution.value.active).has(target.target.id)) {
          if (!target.task.outcome)
            yield* SessionAgentTask.claim(db, events, { taskID: target.task.taskID, outcome: {
              status: "failed", reason: "Execution owner exited before the task finished", inputIDs: [],
            } })
          yield* SessionAgentTask.settle(db, events, { taskID: target.task.taskID })
        }
        const prepared = yield* prepareCacheSafeParams(target.owner.id)
        const ordinary = yield* ordinaryTasks
        const result = yield* ordinary.start({
          parent: target.owner,
          cacheSafeParams: prepared.cacheSafeParams,
          execution: execution.value,
          spawn: {
            followupTo: target.target.id,
            messageSenderSessionID: source.senderSessionID,
            assistantMessageID: input.sender.assistantMessageID,
            toolCallID: input.sender.toolCallID,
            sourceAgent: ownerAgent,
            agent: childAgent,
            authorization,
            prompt: input.message,
            description: input.summary ?? target.task.description,
            runInBackground: true,
          },
        })
        return {
          status: result.status === "completed" ? "delivered" as const
            : live?.status === "running" ? "queued" as const : "resumed" as const,
          agentId: result.agentId,
          inputID: result.inputID!,
          taskID: result.taskID,
        }
      })

    const compact = Effect.fn("SessionRunner.compact")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly requestID?: string
      readonly customInstructions?: string
      readonly model?: ModelV2.Ref
      readonly reason?: "auto" | "manual"
    }) {
      yield* runTurnAttempt(
        input.sessionID,
        undefined,
        1,
        "compact",
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        { consecutiveCapacityFailures: 0, used: false },
        undefined,
        { requestID: input.requestID, customInstructions: input.customInstructions, model: input.model, reason: input.reason },
      )
    })

    const run = Effect.fn("SessionRunner.run")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly force: boolean
    }) {
      if (yield* SessionAgentTask.latest(database.db, input.sessionID)) {
        // Manual operations may drain after Task cleanup. Their advisory continuation
        // must not start another provider turn outside the task admission boundary.
        if (!input.force) return
        return yield* new TaskExecutionError({ message: "Ordinary Task requires its registered execution owner" })
      }
      const context = !initializedSessions.has(input.sessionID) || input.force ? yield* store.context(input.sessionID) : []
      if (!titleInitializedSessions.has(input.sessionID)) {
        titleInitializedSessions.add(input.sessionID)
        const session = yield* store.get(input.sessionID)
        if (
          session &&
          !session.parentID &&
          isDefaultSessionTitle(session.title) &&
          session.metadata?.manualTitle !== session.title
        ) {
          titleEligibleSessions.add(input.sessionID)
        }
      }
      yield* initializeSession(input.sessionID, context)
      if (input.force && recovery.enabled()) {
        const interruption = SessionRecovery.detectTurnInterruption(context)
        if (interruption.kind === "interrupted_turn")
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID: input.sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            text: SessionRecovery.CONTINUATION_PROMPT,
            metadata: { modelVisible: true, recovery: { type: "interrupted_turn" } },
          })
      }
      const forkTranscript = yield* store.forkTranscript(input.sessionID)
      yield* query({
        ...input,
        querySource: forkTranscript?.querySource ?? "repl_main_thread",
      })
    })

    const drainMemoryExtraction = (timeoutMs = 60_000, sessionID?: SessionSchema.ID) =>
      Effect.suspend(() =>
        Fiber.awaitAll(
          sessionID
            ? (memoryExtractions.get(sessionID) ?? [])
            : [...memoryExtractions.values()].flatMap((fibers) => [...fibers]),
        ),
      ).pipe(Effect.timeoutOption(timeoutMs), Effect.asVoid)

    const interruptMaintenance = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() =>
        Fiber.interruptAll([...(memoryExtractions.get(sessionID) ?? []), ...(maintenance.get(sessionID) ?? [])]),
      )

    return Service.of({
      evaluateSubagentStop,
      runTurn,
      messageTask,
      resumeTeam: (sessionID) =>
        Effect.gen(function* () {
      const execution = yield* Effect.serviceOption(SessionExecution.Service)
          if (Option.isNone(execution))
            return yield* new TaskExecutionError({ message: "Team execution ownership is unavailable" })
          const teammates = yield* teamTasks
          yield* teammates.resume(sessionID, execution.value)
        }).pipe(
          Effect.mapError(
            (error) => new TaskExecutionError({ message: error instanceof Error ? error.message : String(error) }),
          ),
        ),
      task: (input) => Effect.gen(function* () {
        const teammates = yield* teamTasks
        if (teammates.owns(input.sessionID, input.taskID)) return yield* teammates.run(input)
        const ordinary = yield* ordinaryTasks
        return yield* ordinary.run(input)
      }),
      cacheSafeParams,
      contextRequest,
      drainMemoryExtraction,
      interruptMaintenance,
      query,
      fork: (input) => isolatedFork.pipe(
        Effect.flatMap((isolate) => isolate(input, { query, releaseCacheSafeParams, evaluateSubagentStop })),
        Effect.provideService(AgentV2.Service, agents),
        Effect.provideService(Database.Service, database),
        Effect.provideService(EventV2.Service, events),
        Effect.provideService(Hook.Service, hooks),
        Effect.provideService(Location.Service, location),
        Effect.provideService(SessionStore.Service, store),
      ),
      releaseCacheSafeParams,
      compact,
      summarize: (sessionID) => Effect.gen(function* () {
        const parent = yield* getSession(sessionID)
        const messages = yield* getContext(sessionID)
        // Resumed sessions can have history without any process-local provider cache.
        const prepared = yield* prepareCacheSafeParams(sessionID)
        yield* sessionMemoryMaintenance.summarize({
          parent, messages, cacheSafeParams: prepared.cacheSafeParams,
          runner: { query: legacyQuery, releaseCacheSafeParams },
        })
      }).pipe(Effect.mapError((error) => new SummaryFailedError({ message: String(error) }))),
      run,
    })
  }),
)

class AgentSources extends Context.Service<
  AgentSources,
  {
    readonly agents?: AgentV2.Interface
    readonly permissions?: PermissionV2.Interface
    readonly skills?: SkillV2.Interface
    readonly hooks?: Hook.Interface
  }
>()("SessionRunner.AgentSources") {}

export const node: LocationNode<Service, FSUtil.Error> = makeLocationNode({
  service: Service,
  layer,
  deps: [
    EventV2.node,
    ExperienceExtraction.node,
    BackgroundJob.node,
    SessionCwd.node,
    TeamStore.node,
    ProjectCopy.node,
    llmClient,
    AgentV2.node,
    ToolRegistry.node,
    PermissionV2.node,
    ReadState.node,
    ToolOutputStore.node,
    SessionRunnerModel.node,
    SessionStore.node,
    SessionGoal.node,
    SessionTodo.node,
    TaskStore.node,
    SessionRecovery.node,
    Location.node,
    MCPInstructions.node,
    MCPTools.node,
    SystemContextRegistry.node,
    SkillGuidance.node,
    SkillV2.node,
    ReferenceGuidance.node,
    Config.node,
    FSUtil.node,
    Global.node,
    Snapshot.node,
    Hook.node,
    Watcher.node,
    SessionPlugin.node,
    SessionTranscript.node,
    Database.node,
  ],
})
