export * as SessionRunner from "./index"

import type {
  EffortValue,
  LLMError,
  Message,
  Model,
  QuerySource,
  SystemPart,
  ThinkingConfig,
  ToolDefinition,
} from "@opencode-ai/llm"
import { Context, Effect, Schema } from "effect"
import type { AgentV2 } from "../../agent"
import type { ModelV2 } from "../../model"
import type { ToolRegistry } from "../../tool/registry"
import type { ToolResultBudget } from "./tool-result-budget"
import type { SessionMessage } from "../message"
import type { SubagentPolicy } from "../subagent-policy"
import { SessionSchema } from "../schema"
import type { ContextSnapshotDecodeError, MessageDecodeError } from "../error"
import { SessionRunnerModel } from "./model"
import type { SystemContext } from "../../system-context/index"
import type { ToolOutputStore } from "../../tool-output-store"
import type { SessionContext } from "@opencode-ai/schema/session-context"

export type RunError =
  | LLMError
  | SessionRunnerModel.Error
  | CompactionFailedError
  | SummaryFailedError
  | MessageDecodeError
  | ContextSnapshotDecodeError
  | SystemContext.InitializationBlocked
  | ToolOutputStore.Error
  | TaskExecutionError

export class TaskExecutionError extends Schema.TaggedErrorClass<TaskExecutionError>()("SessionRunner.TaskExecutionError", {
  message: Schema.String,
}) {}

export class CompactionFailedError extends Schema.TaggedErrorClass<CompactionFailedError>()(
  "SessionRunner.CompactionFailedError",
  { sessionID: SessionSchema.ID },
) {}

export class SummaryFailedError extends Schema.TaggedErrorClass<SummaryFailedError>()("SessionRunner.SummaryFailedError", {
  message: Schema.String,
}) {}

/** Claude query-loop inputs that remain fixed for one main or forked execution. */
export type QueryParams = {
  readonly sessionID: SessionSchema.ID
  readonly force: boolean
  readonly querySource: QuerySource
  readonly maxOutputTokensOverride?: number
  readonly maxTurns?: number
  readonly maxBudgetUsd?: number
  /** Optional Claude-style model used after repeated capacity failures. */
  readonly fallbackModel?: ModelV2.Ref
  readonly taskBudget?: TaskBudget
  readonly skipCacheWrite?: boolean
  readonly cacheSafeParams?: CacheSafeParams
  readonly canUseTool?: CanUseTool
  readonly onMessage?: OnMessage
  /** Internal query users may stop immediately after observing a terminal tool result. */
  readonly shouldStop?: () => boolean
  /** Internal stop enforcement injected before normal Stop hooks. */
  readonly onStop?: () => string | undefined
  /** Subagent-style queries do not execute the parent Session's Stop hooks. */
  readonly runStopHooks?: boolean
}

/** Facts produced by this query, never inferred from an earlier Session answer. */
export type QueryResult = {
  readonly reason:
    | "completed"
    | "no-input"
    | "failed"
    | "empty"
    | "max-turns"
    | "max-budget"
    | "output-limit"
    | "stopped"
    | "blocked"
  readonly inputIDs: ReadonlyArray<SessionMessage.ID>
  readonly assistantMessageID?: SessionMessage.ID
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly text: string
}

export type TaskBudget = {
  readonly total: number
  readonly remaining?: number
}

/** Fork-local execution gate matching Claude Code's canUseTool callback boundary. */
export type CanUseTool = (
  tool: ToolDefinition,
  input: unknown,
) => Effect.Effect<
  | { readonly behavior: "allow"; readonly updatedInput: unknown }
  | { readonly behavior: "deny"; readonly message: string }
>

export type OnMessage = (message: SessionMessage.Message) => Effect.Effect<void>

/** Claude cache-critical request inputs captured before a provider turn. */
export type CacheSafeParams = {
  /** CCB fork workers reuse the parent's exact tool prefix; ordinary agents rebuild their own tool pool. */
  readonly useExactTools?: boolean
  readonly systemPrompt: ReadonlyArray<SystemPart>
  readonly userContext: Readonly<Record<string, string>>
  readonly systemContext: Readonly<Record<string, string>>
  readonly additionalDirectoryContext?: {
    readonly additionalDirectories: ReadonlyArray<string>
    readonly additionalDirectoryInstructions: boolean
  }
  readonly toolUseContext: {
    readonly agent: AgentV2.ID
    readonly model: Model
    readonly toolMaterialization?: ToolRegistry.Materialization
    readonly thinking?: ThinkingConfig
    readonly effort?: EffortValue
    readonly promptCacheKey: string
    readonly subagentPolicy?: SubagentPolicy.Info
    readonly contentReplacementState?: ToolResultBudget.ContentReplacementState
  }
  readonly forkContextMessages: ReadonlyArray<Message>
}

/** Runs one local continuation from already-recorded Session history. */
export interface Interface {
  /** Ordinary Task work uses the same process-local owner as other Session drains. */
  readonly task?: (input: { readonly sessionID: SessionSchema.ID; readonly taskID: string }) => Effect.Effect<QueryResult, RunError>
  /** Explicit /summary extraction uses the same V2 memory fork as automatic maintenance. */
  readonly summarize: (sessionID: SessionSchema.ID) => Effect.Effect<void, RunError>
  /** Returns the latest request that actually reached the provider boundary in this process. */
  readonly contextRequest: (sessionID: SessionSchema.ID) => Effect.Effect<SessionContext.Request | undefined>
  /** Returns the latest exact cache-safe boundary, rebuilding it from durable history when needed. */
  readonly cacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<CacheSafeParams, RunError>
  /** Waits for fire-and-forget Claude memory extraction with its shutdown soft timeout. */
  readonly drainMemoryExtraction: (timeoutMs?: number) => Effect.Effect<void>
  /** Releases an isolated fork's process-local cache-safe state after its query closes. */
  readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Runs the shared Claude query loop against one durable Session boundary. */
  readonly query: (input: QueryParams) => Effect.Effect<QueryResult, RunError>
  /** Runs one Claude-compatible manual compaction without starting a provider continuation. */
  readonly compact: (input: {
    readonly sessionID: SessionSchema.ID
    readonly requestID?: string
    readonly customInstructions?: string
    readonly model?: ModelV2.Ref
    readonly reason?: "auto" | "manual"
  }) => Effect.Effect<void, RunError>
  /** Drains eligible durable work. Explicit runs perform one provider attempt even when no work is eligible. */
  readonly run: (input: {
    readonly sessionID: SessionSchema.ID
    readonly force: boolean
  }) => Effect.Effect<void, RunError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionRunner") {}
