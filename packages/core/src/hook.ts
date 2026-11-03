export * as Hook from "./hook"
export { DEFAULT_MAX_MEMORY, MAX_DISK_BYTES, TaskOutput } from "./hook/task-output"

import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
} from "effect"
import { ChildProcess } from "effect/unstable/process"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Config } from "./config"
import { ConfigHook } from "./config/hook"
import { makeLocationNode } from "./effect/app-node"
import { EventV2 } from "./event"
import { Global } from "./global"
import { substituteArguments } from "./hook/arguments"
import { HookCondition } from "./hook/condition"
import { TaskOutput } from "./hook/task-output"
import { Location } from "./location"
import { AppProcess } from "./process"
import { ClaudePermissionUpdate } from "./permission/claude-update"
import { SessionSchema } from "./session/schema"
import { SessionEvent } from "./session/event"
import { SessionEnvironment } from "./session/environment"
import { SessionCwd } from "./session/cwd"
import { SessionMessage } from "./session/message"
import { Shell } from "./shell"
import { which } from "./util/which"

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1_000
export const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 1_000
export const DEFAULT_AGENT_TIMEOUT_MS = 60 * 1_000
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024

const PermissionBehavior = ClaudePermissionUpdate.Behavior
const PermissionUpdate = ClaudePermissionUpdate.Update

const HookSpecificOutput = Schema.Union([
  Schema.Struct({
    hookEventName: Schema.Literal("PreToolUse"),
    permissionDecision: PermissionBehavior.pipe(Schema.optional),
    permissionDecisionReason: Schema.String.pipe(Schema.optional),
    updatedInput: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("UserPromptSubmit"),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("SessionStart"),
    additionalContext: Schema.String.pipe(Schema.optional),
    initialUserMessage: Schema.String.pipe(Schema.optional),
    watchPaths: Schema.Array(Schema.String).pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("Setup"),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("SubagentStart"),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("PostToolUse"),
    additionalContext: Schema.String.pipe(Schema.optional),
    updatedMCPToolOutput: Schema.Unknown.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("PostToolUseFailure"),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("PermissionDenied"),
    retry: Schema.Boolean.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("Notification"),
    additionalContext: Schema.String.pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("PermissionRequest"),
    decision: Schema.Union([
      Schema.Struct({
        behavior: Schema.Literal("allow"),
        updatedInput: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
        updatedPermissions: Schema.Array(PermissionUpdate).pipe(Schema.optional),
      }),
      Schema.Struct({
        behavior: Schema.Literal("deny"),
        message: Schema.String.pipe(Schema.optional),
        interrupt: Schema.Boolean.pipe(Schema.optional),
      }),
    ]),
  }),
  Schema.Struct({
    hookEventName: Schema.Literals(["Elicitation", "ElicitationResult"]),
    action: Schema.Literals(["accept", "decline", "cancel"]).pipe(Schema.optional),
    content: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literals(["CwdChanged", "FileChanged"]),
    watchPaths: Schema.Array(Schema.String).pipe(Schema.optional),
  }),
  Schema.Struct({
    hookEventName: Schema.Literal("WorktreeCreate"),
    worktreePath: Schema.String,
  }),
])

const SyncOutput = Schema.Struct({
  continue: Schema.Boolean.pipe(Schema.optional),
  suppressOutput: Schema.Boolean.pipe(Schema.optional),
  stopReason: Schema.String.pipe(Schema.optional),
  decision: Schema.Literals(["approve", "block"]).pipe(Schema.optional),
  reason: Schema.String.pipe(Schema.optional),
  systemMessage: Schema.String.pipe(Schema.optional),
  hookSpecificOutput: HookSpecificOutput.pipe(Schema.optional),
})

const AsyncOutput = Schema.Struct({
  async: Schema.Literal(true),
  asyncTimeout: Schema.Number.pipe(Schema.optional),
})

export const Response = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.String.pipe(Schema.optional),
})
export type Response = typeof Response.Type

const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
const decodeOutput = Schema.decodeUnknownExit(SyncOutput)
const decodeResponse = Schema.decodeUnknownOption(Response)
const isAsyncOutput = Schema.is(AsyncOutput)
type CallbackOutput = typeof SyncOutput.Type | typeof AsyncOutput.Type
export type PermissionUpdateValue = typeof PermissionUpdate.Type

export const Events = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Notification",
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "Setup",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "Elicitation",
  "ElicitationResult",
  "ConfigChange",
  "WorktreeCreate",
  "WorktreeRemove",
  "InstructionsLoaded",
  "CwdChanged",
  "FileChanged",
] as const
export type Event = (typeof Events)[number]

type BaseCallbackInput = {
  readonly session_id: SessionSchema.ID
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly agent_id?: string
  readonly agent_type?: string
}

export type PreToolUseCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PreToolUse"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
}

export type PostToolUseCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PostToolUse"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_response: unknown
  readonly tool_use_id: string
}

export type PostToolUseFailureCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PostToolUseFailure"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
  readonly error: string
  readonly is_interrupt?: boolean
}

export type PermissionDeniedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PermissionDenied"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
  readonly reason: string
}

export type NotificationCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "Notification"
  readonly message: string
  readonly title?: string
  readonly notification_type: string
}

export type SetupCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "Setup"
  readonly trigger: "init" | "maintenance"
}

export type StopFailureCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "StopFailure"
  readonly error: string
  readonly error_details?: string
  readonly last_assistant_message?: string
}

export type SubagentStartCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "SubagentStart"
  readonly agent_id: string
  readonly agent_type: string
}

export type SubagentStopCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "SubagentStop"
  readonly stop_hook_active: boolean
  readonly agent_id: string
  readonly agent_transcript_path: string
  readonly agent_type: string
  readonly last_assistant_message?: string
}

export type SessionEndCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "SessionEnd"
  readonly reason: "clear" | "resume" | "logout" | "prompt_input_exit" | "other" | "bypass_permissions_disabled"
}

export type ConfigChangeCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "ConfigChange"
  readonly source: "user_settings" | "project_settings" | "local_settings" | "policy_settings" | "skills"
  readonly file_path?: string
}

export type InstructionsLoadedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "InstructionsLoaded"
  readonly file_path: string
  readonly memory_type: "User" | "Project" | "Local" | "Managed"
  readonly load_reason: "session_start" | "nested_traversal" | "path_glob_match" | "include" | "compact"
  readonly globs?: ReadonlyArray<string>
  readonly trigger_file_path?: string
  readonly parent_file_path?: string
}

export type CwdChangedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "CwdChanged"
  readonly old_cwd: string
  readonly new_cwd: string
}

export type ElicitationCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "Elicitation"
  readonly mcp_server_name: string
  readonly message: string
  readonly mode?: "form" | "url"
  readonly url?: string
  readonly elicitation_id?: string
  readonly requested_schema?: Readonly<Record<string, unknown>>
}

export type ElicitationResultCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "ElicitationResult"
  readonly mcp_server_name: string
  readonly elicitation_id?: string
  readonly mode?: "form" | "url"
  readonly action: "accept" | "decline" | "cancel"
  readonly content?: Readonly<Record<string, unknown>>
}

export type FileChangedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "FileChanged"
  readonly file_path: string
  readonly event: "change" | "add" | "unlink"
}

export type WorktreeCreateCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "WorktreeCreate"
  readonly name: string
}

export type WorktreeRemoveCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "WorktreeRemove"
  readonly worktree_path: string
}

export type TeammateIdleCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "TeammateIdle"
  readonly teammate_name: string
  readonly team_name: string
}

export type PermissionRequestCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PermissionRequest"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly permission_suggestions?: ReadonlyArray<PermissionUpdateValue>
}

export type UserPromptSubmitCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "UserPromptSubmit"
  readonly prompt: string
}

export type StopCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "Stop"
  readonly stop_hook_active: boolean
  readonly last_assistant_message?: string
}

export type PreCompactCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PreCompact"
  readonly trigger: "manual" | "auto"
  readonly custom_instructions: string | null
}

export type PostCompactCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "PostCompact"
  readonly trigger: "manual" | "auto"
  readonly compact_summary: string
}

export type SessionStartCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "SessionStart"
  readonly source: "startup" | "resume" | "clear" | "compact"
  readonly agent_type?: string
  readonly model?: string
}

export type TaskCreatedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "TaskCreated"
  readonly task_id: string
  readonly task_subject: string
  readonly task_description?: string
  readonly teammate_name?: string
  readonly team_name?: string
}

export type TaskCompletedCallbackInput = BaseCallbackInput & {
  readonly hook_event_name: "TaskCompleted"
  readonly task_id: string
  readonly task_subject: string
  readonly task_description?: string
  readonly teammate_name?: string
  readonly team_name?: string
}

export type CallbackInput =
  | PreToolUseCallbackInput
  | PostToolUseCallbackInput
  | PostToolUseFailureCallbackInput
  | PermissionDeniedCallbackInput
  | NotificationCallbackInput
  | SetupCallbackInput
  | StopFailureCallbackInput
  | SubagentStartCallbackInput
  | SubagentStopCallbackInput
  | SessionEndCallbackInput
  | ConfigChangeCallbackInput
  | InstructionsLoadedCallbackInput
  | CwdChangedCallbackInput
  | ElicitationCallbackInput
  | ElicitationResultCallbackInput
  | FileChangedCallbackInput
  | WorktreeCreateCallbackInput
  | WorktreeRemoveCallbackInput
  | TeammateIdleCallbackInput
  | PermissionRequestCallbackInput
  | UserPromptSubmitCallbackInput
  | StopCallbackInput
  | PreCompactCallbackInput
  | PostCompactCallbackInput
  | SessionStartCallbackInput
  | TaskCreatedCallbackInput
  | TaskCompletedCallbackInput

type CallbackFunction = {
  bivarianceHack(
    input: CallbackInput,
    toolUseID: string | null,
    signal: AbortSignal | undefined,
    hookIndex?: number,
  ): CallbackOutput | Promise<CallbackOutput> | Effect.Effect<CallbackOutput, unknown>
}["bivarianceHack"]

export type Callback = {
  readonly type: "callback"
  readonly callback: CallbackFunction
  readonly timeout?: number
  readonly internal?: boolean
  readonly statusMessage?: string
}

export type FunctionHook = {
  readonly type: "function"
  readonly id?: string
  readonly timeout?: number
  readonly callback: (
    messages: ReadonlyArray<SessionMessage.Message>,
    signal: AbortSignal,
  ) => boolean | Promise<boolean> | Effect.Effect<boolean, unknown>
  readonly errorMessage: string
  readonly statusMessage?: string
}

export type RuntimeHook = ConfigHook.Persisted | Callback | FunctionHook

export type Outcome = "success" | "blocking" | "non_blocking_error" | "cancelled"

export type Execution = {
  readonly hookID?: string
  readonly hookName?: string
  readonly hookEvent?: Event
  readonly toolUseID?: string
  readonly command: string
  readonly outcome: Outcome
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly durationMs: number
  readonly statusMessage?: string
  readonly blockingError?: string
  readonly preventContinuation?: boolean
  readonly stopReason?: string
  readonly systemMessage?: string
  readonly additionalContext?: string
  readonly initialUserMessage?: string
  readonly watchPaths?: ReadonlyArray<string>
  readonly outsideOutput?: string
  readonly modelVisibleOutput?: string
  readonly backgrounded?: boolean
  readonly asyncRewake?: boolean
  readonly hookSpecificOutput?: typeof HookSpecificOutput.Type
  readonly jsonOutput?: typeof SyncOutput.Type
}

export type AsyncCompletion = {
  readonly execution: Execution
  readonly asyncRewake: boolean
  readonly rewake?: string
}

export type HookProgress = {
  readonly command: string
  readonly statusMessage?: string
}

export type PromptEvaluationInput = {
  readonly prompt: string
  readonly model?: string
  readonly signal: AbortSignal
}

export type AgentEvaluationInput = {
  readonly prompt: string
  readonly model?: string
  readonly signal: AbortSignal
  readonly transcriptPath: string
}

type BaseInput = {
  readonly sessionID: SessionSchema.ID
  readonly permissionMode?: string
  readonly agentID?: string
  readonly agentType?: string
  readonly transcriptPath?: string
  readonly signal?: AbortSignal
  readonly messages?: ReadonlyArray<SessionMessage.Message>
  readonly evaluatePrompt?: (input: PromptEvaluationInput) => Effect.Effect<string, unknown>
  readonly evaluateAgent?: (input: AgentEvaluationInput) => Effect.Effect<unknown, unknown>
  readonly onProgress?: (progress: HookProgress) => Effect.Effect<void>
  readonly onAsyncComplete?: (completion: AsyncCompletion) => Effect.Effect<void>
}

export type PreToolUseInput = BaseInput & {
  readonly toolName: string
  readonly toolInput: unknown
  readonly toolUseID: string
}

export type PostToolUseInput = BaseInput & {
  readonly toolName: string
  readonly toolInput: unknown
  readonly toolResponse: unknown
  readonly toolUseID: string
}

export type PostToolUseFailureInput = BaseInput & {
  readonly toolName: string
  readonly toolInput: unknown
  readonly toolUseID: string
  readonly error: string
  readonly isInterrupt?: boolean
}

export type PermissionDeniedInput = BaseInput & {
  readonly toolName: string
  readonly toolInput: unknown
  readonly toolUseID: string
  readonly reason: string
}

export type NotificationInput = BaseInput & {
  readonly message: string
  readonly title?: string
  readonly notificationType: string
}

export type SetupInput = BaseInput & {
  readonly trigger: "init" | "maintenance"
}

export type StopFailureInput = BaseInput & {
  readonly error: string
  readonly errorDetails?: string
  readonly lastAssistantMessage?: string
}

export type SubagentStartInput = BaseInput & {
  readonly agentID: string
  readonly agentType: string
}

export type SubagentStopInput = BaseInput & {
  readonly stopHookActive: boolean
  readonly agentID: string
  readonly agentTranscriptPath: string
  readonly agentType: string
  readonly lastAssistantMessage?: string
}

export type SessionEndInput = BaseInput & {
  readonly reason: "clear" | "resume" | "logout" | "prompt_input_exit" | "other" | "bypass_permissions_disabled"
}

export type ConfigChangeInput = BaseInput & {
  readonly source: "user_settings" | "project_settings" | "local_settings" | "policy_settings" | "skills"
  readonly filePath?: string
}

export type InstructionsLoadedInput = BaseInput & {
  readonly filePath: string
  readonly memoryType: "User" | "Project" | "Local" | "Managed"
  readonly loadReason: "session_start" | "nested_traversal" | "path_glob_match" | "include" | "compact"
  readonly globs?: ReadonlyArray<string>
  readonly triggerFilePath?: string
  readonly parentFilePath?: string
}

export type CwdChangedInput = BaseInput & {
  readonly oldCwd: string
  readonly newCwd: string
}

export type ElicitationInput = BaseInput & {
  readonly serverName: string
  readonly message: string
  readonly mode?: "form" | "url"
  readonly url?: string
  readonly elicitationID?: string
  readonly requestedSchema?: Readonly<Record<string, unknown>>
}

export type ElicitationResultInput = BaseInput & {
  readonly serverName: string
  readonly elicitationID?: string
  readonly mode?: "form" | "url"
  readonly action: "accept" | "decline" | "cancel"
  readonly content?: Readonly<Record<string, unknown>>
}

export type FileChangedInput = BaseInput & {
  readonly filePath: string
  readonly event: "change" | "add" | "unlink"
}

export type WorktreeCreateInput = BaseInput & { readonly name: string }
export type WorktreeRemoveInput = BaseInput & { readonly worktreePath: string }
export type TeammateIdleInput = BaseInput & { readonly teammateName: string; readonly teamName: string }

export type PermissionRequestInput = BaseInput & {
  readonly toolName: string
  readonly toolInput: unknown
  readonly permissionSuggestions?: ReadonlyArray<PermissionUpdateValue>
}

export type UserPromptSubmitInput = BaseInput & {
  readonly prompt: string
}

export type StopInput = BaseInput & {
  readonly stopHookActive: boolean
  readonly lastAssistantMessage?: string
}

export type PreCompactInput = BaseInput & {
  readonly trigger: "manual" | "auto"
  readonly customInstructions?: string
}

export type PostCompactInput = BaseInput & {
  readonly trigger: "manual" | "auto"
  readonly compactSummary: string
}

export type SessionStartInput = BaseInput & {
  readonly source: "startup" | "resume" | "clear" | "compact"
  readonly agentType?: string
  readonly model?: string
}

export type TaskCreatedInput = BaseInput & {
  readonly taskID: string
  readonly taskSubject: string
  readonly taskDescription?: string
  readonly teammateName?: string
  readonly teamName?: string
}

export type TaskCompletedInput = BaseInput & {
  readonly taskID: string
  readonly taskSubject: string
  readonly taskDescription?: string
  readonly teammateName?: string
  readonly teamName?: string
}

type Input =
  | PreToolUseInput
  | PostToolUseInput
  | PostToolUseFailureInput
  | PermissionDeniedInput
  | NotificationInput
  | SetupInput
  | StopFailureInput
  | SubagentStartInput
  | SubagentStopInput
  | SessionEndInput
  | ConfigChangeInput
  | InstructionsLoadedInput
  | CwdChangedInput
  | ElicitationInput
  | ElicitationResultInput
  | FileChangedInput
  | WorktreeCreateInput
  | WorktreeRemoveInput
  | TeammateIdleInput
  | PermissionRequestInput
  | UserPromptSubmitInput
  | StopInput
  | PreCompactInput
  | PostCompactInput
  | SessionStartInput
  | TaskCreatedInput
  | TaskCompletedInput

export type PreToolUseResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
  readonly preventContinuation: boolean
  readonly stopReason?: string
  readonly permissionDecision?: "allow" | "deny" | "ask"
  readonly permissionDecisionReason?: string
  readonly updatedInput?: Readonly<Record<string, unknown>>
  readonly additionalContexts: ReadonlyArray<string>
}

export type PostToolUseResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
  readonly preventContinuation: boolean
  readonly stopReason?: string
  readonly additionalContexts: ReadonlyArray<string>
  readonly updatedMCPToolOutput?: unknown
}

export type PostToolUseFailureResult = Omit<PostToolUseResult, "updatedMCPToolOutput">

export type PermissionDeniedResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly retry: boolean
}

export type PermissionRequestResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly decision?: Extract<
    typeof HookSpecificOutput.Type,
    { readonly hookEventName: "PermissionRequest" }
  >["decision"]
}

export type UserPromptSubmitResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
  readonly preventContinuation: boolean
  readonly stopReason?: string
  readonly additionalContexts: ReadonlyArray<string>
}

export type StopResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
  readonly preventContinuation: boolean
  readonly stopReason?: string
  readonly aborted: boolean
}

export type PreCompactResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly newCustomInstructions?: string
  readonly userDisplayMessage?: string
}

export type PostCompactResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly userDisplayMessage?: string
}

export type SessionStartResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly additionalContexts: ReadonlyArray<string>
  readonly initialUserMessage?: string
  readonly watchPaths: ReadonlyArray<string>
}

export type TaskHookResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
}

export type EnvironmentHookResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly watchPaths: ReadonlyArray<string>
  readonly systemMessages: ReadonlyArray<string>
}

export type ElicitationResponse = {
  readonly action: "accept" | "decline" | "cancel"
  readonly content?: Readonly<Record<string, unknown>>
}

export type ElicitationHookResult = {
  readonly executions: ReadonlyArray<Execution>
  readonly blockingErrors: ReadonlyArray<string>
  readonly response?: ElicitationResponse
}

export type SessionHookInput = {
  readonly sessionID: SessionSchema.ID
  readonly event?: Event
  readonly hook: RuntimeHook
  readonly matcher?: string
  readonly skillRoot?: string
  readonly onSuccess?: (hook: RuntimeHook, execution: Execution) => Effect.Effect<void>
}

export type RegisteredHookInput = {
  readonly hooks: ReadonlyArray<RuntimeHook>
  readonly event?: Event
  readonly matcher?: string
  readonly pluginRoot?: string
}

export interface Interface {
  readonly hasStop: boolean
  readonly hasWorktreeCreate?: (sessionID: SessionSchema.ID) => boolean
  readonly hasInstructionsLoaded?: (sessionID: SessionSchema.ID) => boolean
  readonly preToolUse: (input: PreToolUseInput) => Effect.Effect<PreToolUseResult>
  readonly postToolUse: (input: PostToolUseInput) => Effect.Effect<PostToolUseResult>
  readonly postToolUseFailure: (input: PostToolUseFailureInput) => Effect.Effect<PostToolUseFailureResult>
  readonly permissionDenied: (input: PermissionDeniedInput) => Effect.Effect<PermissionDeniedResult>
  readonly notification?: (input: NotificationInput) => Effect.Effect<UserPromptSubmitResult>
  readonly setup?: (input: SetupInput) => Effect.Effect<UserPromptSubmitResult>
  readonly stopFailure?: (input: StopFailureInput) => Effect.Effect<void>
  readonly subagentStart?: (input: SubagentStartInput) => Effect.Effect<UserPromptSubmitResult>
  readonly subagentStop?: (input: SubagentStopInput) => Effect.Effect<StopResult>
  readonly sessionEnd?: (input: SessionEndInput) => Effect.Effect<void>
  readonly configChange?: (input: ConfigChangeInput) => Effect.Effect<TaskHookResult>
  readonly instructionsLoaded?: (input: InstructionsLoadedInput) => Effect.Effect<void>
  readonly cwdChanged?: (input: CwdChangedInput) => Effect.Effect<EnvironmentHookResult>
  readonly elicitation?: (input: ElicitationInput) => Effect.Effect<ElicitationHookResult>
  readonly elicitationResult?: (input: ElicitationResultInput) => Effect.Effect<ElicitationHookResult>
  readonly fileChanged?: (input: FileChangedInput) => Effect.Effect<EnvironmentHookResult>
  readonly worktreeCreate?: (
    input: WorktreeCreateInput,
  ) => Effect.Effect<{ readonly executions: ReadonlyArray<Execution>; readonly worktreePath?: string }>
  readonly worktreeRemove?: (input: WorktreeRemoveInput) => Effect.Effect<ReadonlyArray<Execution>>
  readonly teammateIdle?: (input: TeammateIdleInput) => Effect.Effect<TaskHookResult>
  readonly permissionRequest: (input: PermissionRequestInput) => Effect.Effect<PermissionRequestResult>
  readonly userPromptSubmit: (input: UserPromptSubmitInput) => Effect.Effect<UserPromptSubmitResult>
  readonly userPromptSubmitWithHistory?: <E>(
    input: UserPromptSubmitInput,
    history: Effect.Effect<ReadonlyArray<SessionMessage.Message>, E>,
  ) => Effect.Effect<UserPromptSubmitResult, E>
  readonly stop: (input: StopInput) => Effect.Effect<StopResult>
  readonly preCompact: (input: PreCompactInput) => Effect.Effect<PreCompactResult>
  readonly postCompact: (input: PostCompactInput) => Effect.Effect<PostCompactResult>
  readonly sessionStart: (input: SessionStartInput) => Effect.Effect<SessionStartResult>
  readonly taskCreated: (input: TaskCreatedInput) => Effect.Effect<TaskHookResult>
  readonly taskCompleted: (input: TaskCompletedInput) => Effect.Effect<TaskHookResult>
  readonly addSession: (input: SessionHookInput) => Effect.Effect<void>
  readonly removeSession: (
    input: Pick<SessionHookInput, "sessionID" | "hook"> & { readonly event?: Event },
  ) => Effect.Effect<void>
  readonly clearSession: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly register: (input: RegisteredHookInput) => Effect.Effect<string>
  readonly unregister: (id: string) => Effect.Effect<void>
  readonly addFunction: (
    input: Omit<SessionHookInput, "hook"> & Omit<FunctionHook, "type" | "id"> & { readonly id?: string },
  ) => Effect.Effect<string>
  readonly removeFunction: (input: { readonly sessionID: SessionSchema.ID; readonly id: string }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/Hook") {}

const parseOutput = (stdout: string) => {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith("{")) return { plainText: stdout } as const
  const parsed = Option.getOrUndefined(decodeJson(trimmed))
  if (parsed === undefined) return { plainText: stdout } as const
  const decoded = decodeOutput(parsed)
  if (Exit.isSuccess(decoded)) return { json: decoded.value } as const
  return {
    plainText: stdout,
    validationError:
      `Hook JSON output validation failed:\n${Cause.pretty(decoded.cause)}` +
      `\n\nThe hook's output was: ${JSON.stringify(parsed, null, 2)}`,
  } as const
}

const parseHttpOutput = (body: string) => {
  const trimmed = body.trim()
  const parsed = Option.getOrUndefined(decodeJson(trimmed === "" ? "{}" : trimmed))
  if (trimmed !== "" && !trimmed.startsWith("{"))
    return {
      validationError: `HTTP hook must return JSON, but got non-JSON response body: ${trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed}`,
    } as const
  if (parsed === undefined) return { validationError: "HTTP hook must return valid JSON, but parsing failed" } as const
  if (isAsyncOutput(parsed)) return { async: true } as const
  const decoded = decodeOutput(parsed)
  if (Exit.isSuccess(decoded)) return { json: decoded.value } as const
  return {
    validationError:
      `Hook JSON output validation failed:\n${Cause.pretty(decoded.cause)}` +
      `\n\nThe hook's output was: ${JSON.stringify(parsed, null, 2)}`,
  } as const
}

const parseAsyncOutput = (stdout: string) =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      const parsed = Option.getOrUndefined(decodeJson(line))
      if (parsed === undefined || isAsyncOutput(parsed)) return []
      const decoded = decodeOutput(parsed)
      return Exit.isSuccess(decoded) ? [decoded.value] : []
    })
    .at(0)

// Own both sides of the race so cancellation also awaits evaluator cleanup.
const raceEvaluation = <A, E, B>(
  evaluation: Effect.Effect<A, E>,
  cancellation: Effect.Effect<B>,
  controller: AbortController,
) =>
  Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worker = yield* restore(evaluation).pipe(Effect.forkScoped)
        const deadline = yield* restore(cancellation).pipe(Effect.forkScoped)
        return yield* restore(Effect.raceFirst(Fiber.join(worker), Fiber.join(deadline))).pipe(
          Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
          Effect.ensuring(Fiber.interruptAll([worker, deadline])),
        )
      }),
    ),
  )

const projectSyncOutput = (output: typeof SyncOutput.Type) => {
  const specific = output.hookSpecificOutput
  const blockingError =
    output.decision === "block"
      ? (output.reason ?? "Blocked by hook")
      : specific?.hookEventName === "PreToolUse" && specific.permissionDecision === "deny"
        ? (specific.permissionDecisionReason ?? output.reason ?? "Blocked by hook")
        : (specific?.hookEventName === "Elicitation" || specific?.hookEventName === "ElicitationResult") &&
            specific.action === "decline"
          ? (output.reason ?? "Elicitation denied by hook")
          : undefined
  return {
    outcome: blockingError === undefined ? ("success" as const) : ("blocking" as const),
    blockingError,
    preventContinuation: output.continue === false ? true : undefined,
    stopReason: output.continue === false ? output.stopReason : undefined,
    systemMessage: output.systemMessage,
    additionalContext: specific && "additionalContext" in specific ? specific.additionalContext : undefined,
    initialUserMessage: specific?.hookEventName === "SessionStart" ? specific.initialUserMessage : undefined,
    watchPaths:
      specific?.hookEventName === "SessionStart" ||
      specific?.hookEventName === "CwdChanged" ||
      specific?.hookEventName === "FileChanged"
        ? specific.watchPaths
        : undefined,
    hookSpecificOutput: specific,
    jsonOutput: output,
  }
}

const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void)
      return
    }
    const abort = () => resume(Effect.void)
    signal.addEventListener("abort", abort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })

type MatchedHook = {
  readonly hook: RuntimeHook
  readonly matcher?: string
  readonly pluginRoot?: string
  readonly skillRoot?: string
  readonly onSuccess?: SessionHookInput["onSuccess"]
}

const matchesPattern = (query: string, matcher: string | undefined) => {
  if (!matcher || matcher === "*") return true
  if (/^[a-zA-Z0-9_|]+$/.test(matcher)) return matcher.split("|").includes(query)
  return Option.match(Option.liftThrowable((value: string) => new RegExp(value))(matcher), {
    onNone: () => false,
    onSome: (pattern) => pattern.test(query),
  })
}

const equal = (left: RuntimeHook, right: RuntimeHook) => {
  if (left.type !== right.type) return false
  if (left.type === "callback" || right.type === "callback") return left === right
  if (left.type === "function" && right.type === "function") return left.id !== undefined && left.id === right.id
  if (left.type === "function" || right.type === "function") return false
  const sameIf = (a: { readonly if?: string }, b: { readonly if?: string }) => (a.if ?? "") === (b.if ?? "")
  if (left.type === "command" && right.type === "command")
    return left.command === right.command && (left.shell ?? "bash") === (right.shell ?? "bash") && sameIf(left, right)
  if (left.type === "prompt" && right.type === "prompt") return left.prompt === right.prompt && sameIf(left, right)
  if (left.type === "agent" && right.type === "agent") return left.prompt === right.prompt && sameIf(left, right)
  if (left.type === "http" && right.type === "http") return left.url === right.url && sameIf(left, right)
  return false
}

const windowsPathToPosixPath = (value: string) => {
  if (value.startsWith("\\\\")) return value.replace(/\\/g, "/")
  const match = value.match(/^([A-Za-z]):[/\\]/)
  if (!match) return value.replace(/\\/g, "/")
  return `/${match[1]!.toLowerCase()}${value.slice(2).replace(/\\/g, "/")}`
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const processService = yield* AppProcess.Service
    const events = yield* EventV2.Service
    const sessionEnvironment = yield* SessionEnvironment.Service
    const sessionCwd = yield* SessionCwd.Service
    const scope = yield* Scope.Scope
    const entries = yield* config.entries()
    const disabled = Config.latest(entries, "disableAllHooks") === true
    const documents = entries.filter((entry): entry is Config.Document => entry.type === "document")
    const policy = {
      allowedUrls: documents.some((entry) => entry.info.allowedHttpHookUrls !== undefined)
        ? Array.from(new Set(documents.flatMap((entry) => entry.info.allowedHttpHookUrls ?? [])))
        : undefined,
      allowedEnvVars: documents.some((entry) => entry.info.httpHookAllowedEnvVars !== undefined)
        ? Array.from(new Set(documents.flatMap((entry) => entry.info.httpHookAllowedEnvVars ?? [])))
        : undefined,
    }
    const configured = (event: Event) =>
      entries.flatMap((entry) =>
        entry.type === "document"
          ? (entry.info.hooks?.[event] ?? []).flatMap((matcher) =>
              matcher.hooks.map((hook) => ({ hook, matcher: matcher.matcher })),
            )
          : [],
      )
    const registered = new Map<string, RegisteredHookInput>()
    const session = new Map<SessionSchema.ID, SessionHookInput[]>()
    const matching = (event: Event, sessionID: SessionSchema.ID, query?: string) => {
      if (disabled) return []
      // Match Claude tool names while preserving the tool's existing name in hook input.
      const aliases =
        query !== undefined &&
        ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied"].includes(event)
          ? [
              "Agent",
              "AskUserQuestion",
              "Bash",
              "Edit",
              "ExitPlanMode",
              "Glob",
              "Grep",
              "KillShell",
              "Read",
              "Skill",
              "TodoWrite",
              "WebFetch",
              "WebSearch",
              "Write",
            ]
              .filter(
                (name) =>
                  ClaudePermissionUpdate.resolveToolName(name, []) ===
                  ClaudePermissionUpdate.resolveToolName(query, []),
              )
              .concat(ClaudePermissionUpdate.resolveToolName(query, []))
          : []
      const matched: MatchedHook[] = [
        ...configured(event),
        ...Array.from(registered.values())
          .filter((entry) => (entry.event ?? "Stop") === event)
          .flatMap((entry) =>
            entry.hooks.map((hook) => ({ hook, matcher: entry.matcher, pluginRoot: entry.pluginRoot })),
          ),
        ...(session.get(sessionID) ?? [])
          .filter((entry) => (entry.event ?? "Stop") === event)
          .map((entry) => ({
            hook: entry.hook,
            matcher: entry.matcher,
            skillRoot: entry.skillRoot,
            onSuccess: entry.onSuccess,
          })),
      ].filter(
        (entry) => query === undefined || [query, ...aliases].some((name) => matchesPattern(name, entry.matcher)),
      )
      const key = (entry: MatchedHook, payload: string) => `${entry.pluginRoot ?? entry.skillRoot ?? ""}\0${payload}`
      const commandHooks = Array.from(
        new Map(
          matched
            .filter(
              (entry): entry is MatchedHook & { readonly hook: ConfigHook.Command } => entry.hook.type === "command",
            )
            .map((entry) => [
              key(entry, `${entry.hook.shell ?? "bash"}\0${entry.hook.command}\0${entry.hook.if ?? ""}`),
              entry,
            ]),
        ).values(),
      )
      const promptHooks = Array.from(
        new Map(
          matched
            .filter(
              (entry): entry is MatchedHook & { readonly hook: ConfigHook.Prompt } => entry.hook.type === "prompt",
            )
            .map((entry) => [key(entry, `${entry.hook.prompt}\0${entry.hook.if ?? ""}`), entry]),
        ).values(),
      )
      const agentHooks = Array.from(
        new Map(
          matched
            .filter((entry): entry is MatchedHook & { readonly hook: ConfigHook.Agent } => entry.hook.type === "agent")
            .map((entry) => [key(entry, `${entry.hook.prompt}\0${entry.hook.if ?? ""}`), entry]),
        ).values(),
      )
      const httpHooks = Array.from(
        new Map(
          matched
            .filter((entry): entry is MatchedHook & { readonly hook: ConfigHook.Http } => entry.hook.type === "http")
            .map((entry) => [key(entry, `${entry.hook.url}\0${entry.hook.if ?? ""}`), entry]),
        ).values(),
      )
      const callbackHooks = matched.filter((entry) => entry.hook.type === "callback")
      const functionHooks = matched.filter((entry) => entry.hook.type === "function")
      return [...commandHooks, ...promptHooks, ...agentHooks, ...httpHooks, ...callbackHooks, ...functionHooks]
    }
    const display = (hook: RuntimeHook) => {
      if (hook.type === "command") return hook.command
      if (hook.type === "http") return hook.url
      if (hook.type === "prompt" || hook.type === "agent") return hook.prompt
      return hook.type
    }
    const structuredInput = (input: Input, event: Event): CallbackInput => {
      const base = {
        session_id: input.sessionID,
        transcript_path: input.transcriptPath ?? "",
        cwd: sessionCwd.current(input.sessionID, location.directory),
        permission_mode: input.permissionMode,
        agent_id: input.agentID,
        agent_type: input.agentType,
      }
      if (event === "PreToolUse") {
        const tool = input as PreToolUseInput
        return {
          ...base,
          hook_event_name: "PreToolUse",
          tool_name: tool.toolName,
          tool_input: tool.toolInput,
          tool_use_id: tool.toolUseID,
        }
      }
      if (event === "PostToolUse") {
        const tool = input as PostToolUseInput
        return {
          ...base,
          hook_event_name: "PostToolUse",
          tool_name: tool.toolName,
          tool_input: tool.toolInput,
          tool_response: tool.toolResponse,
          tool_use_id: tool.toolUseID,
        }
      }
      if (event === "PostToolUseFailure") {
        const tool = input as PostToolUseFailureInput
        return {
          ...base,
          hook_event_name: "PostToolUseFailure",
          tool_name: tool.toolName,
          tool_input: tool.toolInput,
          tool_use_id: tool.toolUseID,
          error: tool.error,
          is_interrupt: tool.isInterrupt,
        }
      }
      if (event === "PermissionDenied") {
        const tool = input as PermissionDeniedInput
        return {
          ...base,
          hook_event_name: "PermissionDenied",
          tool_name: tool.toolName,
          tool_input: tool.toolInput,
          tool_use_id: tool.toolUseID,
          reason: tool.reason,
        }
      }
      if (event === "Notification") {
        const notification = input as NotificationInput
        return {
          ...base,
          hook_event_name: "Notification",
          message: notification.message,
          title: notification.title,
          notification_type: notification.notificationType,
        }
      }
      if (event === "Setup") {
        return {
          ...base,
          hook_event_name: "Setup",
          trigger: (input as SetupInput).trigger,
        }
      }
      if (event === "StopFailure") {
        const failure = input as StopFailureInput
        return {
          ...base,
          hook_event_name: "StopFailure",
          error: failure.error,
          error_details: failure.errorDetails,
          last_assistant_message: failure.lastAssistantMessage,
        }
      }
      if (event === "SubagentStart") {
        const start = input as SubagentStartInput
        return {
          ...base,
          hook_event_name: "SubagentStart",
          agent_id: start.agentID,
          agent_type: start.agentType,
        }
      }
      if (event === "SubagentStop") {
        const stop = input as SubagentStopInput
        return {
          ...base,
          hook_event_name: "SubagentStop",
          stop_hook_active: stop.stopHookActive,
          agent_id: stop.agentID,
          agent_transcript_path: stop.agentTranscriptPath,
          agent_type: stop.agentType,
          last_assistant_message: stop.lastAssistantMessage,
        }
      }
      if (event === "SessionEnd") {
        return {
          ...base,
          hook_event_name: "SessionEnd",
          reason: (input as SessionEndInput).reason,
        }
      }
      if (event === "ConfigChange") {
        const change = input as ConfigChangeInput
        return {
          ...base,
          hook_event_name: "ConfigChange",
          source: change.source,
          file_path: change.filePath,
        }
      }
      if (event === "InstructionsLoaded") {
        const loaded = input as InstructionsLoadedInput
        return {
          ...base,
          hook_event_name: "InstructionsLoaded",
          file_path: loaded.filePath,
          memory_type: loaded.memoryType,
          load_reason: loaded.loadReason,
          globs: loaded.globs,
          trigger_file_path: loaded.triggerFilePath,
          parent_file_path: loaded.parentFilePath,
        }
      }
      if (event === "CwdChanged") {
        const changed = input as CwdChangedInput
        return {
          ...base,
          hook_event_name: "CwdChanged",
          old_cwd: changed.oldCwd,
          new_cwd: changed.newCwd,
        }
      }
      if (event === "Elicitation") {
        const elicitation = input as ElicitationInput
        return {
          ...base,
          hook_event_name: "Elicitation",
          mcp_server_name: elicitation.serverName,
          message: elicitation.message,
          mode: elicitation.mode,
          url: elicitation.url,
          elicitation_id: elicitation.elicitationID,
          requested_schema: elicitation.requestedSchema,
        }
      }
      if (event === "ElicitationResult") {
        const result = input as ElicitationResultInput
        return {
          ...base,
          hook_event_name: "ElicitationResult",
          mcp_server_name: result.serverName,
          elicitation_id: result.elicitationID,
          mode: result.mode,
          action: result.action,
          content: result.content,
        }
      }
      if (event === "FileChanged") {
        const changed = input as FileChangedInput
        return {
          ...base,
          hook_event_name: "FileChanged",
          file_path: changed.filePath,
          event: changed.event,
        }
      }
      if (event === "WorktreeCreate") {
        return {
          ...base,
          hook_event_name: "WorktreeCreate",
          name: (input as WorktreeCreateInput).name,
        }
      }
      if (event === "WorktreeRemove") {
        return {
          ...base,
          hook_event_name: "WorktreeRemove",
          worktree_path: (input as WorktreeRemoveInput).worktreePath,
        }
      }
      if (event === "TeammateIdle") {
        const idle = input as TeammateIdleInput
        return {
          ...base,
          hook_event_name: "TeammateIdle",
          teammate_name: idle.teammateName,
          team_name: idle.teamName,
        }
      }
      if (event === "PermissionRequest") {
        const tool = input as PermissionRequestInput
        return {
          ...base,
          hook_event_name: "PermissionRequest",
          tool_name: tool.toolName,
          tool_input: tool.toolInput,
          permission_suggestions: tool.permissionSuggestions,
        }
      }
      if (event === "UserPromptSubmit") {
        return {
          ...base,
          hook_event_name: "UserPromptSubmit",
          prompt: (input as UserPromptSubmitInput).prompt,
        }
      }
      if (event === "Stop") {
        const stop = input as StopInput
        return {
          ...base,
          hook_event_name: "Stop",
          stop_hook_active: stop.stopHookActive,
          last_assistant_message: stop.lastAssistantMessage,
        }
      }
      if (event === "PreCompact") {
        const compact = input as PreCompactInput
        return {
          ...base,
          hook_event_name: "PreCompact",
          trigger: compact.trigger,
          custom_instructions: compact.customInstructions ?? null,
        }
      }
      if (event === "PostCompact") {
        const compact = input as PostCompactInput
        return {
          ...base,
          hook_event_name: "PostCompact",
          trigger: compact.trigger,
          compact_summary: compact.compactSummary,
        }
      }
      if (event === "SessionStart") {
        const start = input as SessionStartInput
        return {
          ...base,
          hook_event_name: "SessionStart",
          source: start.source,
          agent_type: start.agentType,
          model: start.model,
        }
      }
      const task = input as TaskCreatedInput | TaskCompletedInput
      if (event === "TaskCreated") {
        return {
          ...base,
          hook_event_name: "TaskCreated",
          task_id: task.taskID,
          task_subject: task.taskSubject,
          task_description: task.taskDescription,
          teammate_name: task.teammateName,
          team_name: task.teamName,
        }
      }
      return {
        ...base,
        hook_event_name: "TaskCompleted",
        task_id: task.taskID,
        task_subject: task.taskSubject,
        task_description: task.taskDescription,
        teammate_name: task.teammateName,
        team_name: task.teamName,
      }
    }
    const jsonInput = (input: Input, event: Event) => JSON.stringify(structuredInput(input, event))

    const publishHookStarted = Effect.fn("Hook.publishStarted")(function* (
      input: Input,
      lifecycle: {
        readonly hookID: string
        readonly hookName: string
        readonly hookEvent: Event
        readonly toolUseID?: string
      },
    ) {
      yield* events.publish(SessionEvent.Hook.Started, {
        sessionID: input.sessionID,
        timestamp: yield* DateTime.now,
        ...lifecycle,
      })
    })

    const publishHookProgress = Effect.fn("Hook.publishProgress")(function* (
      input: Input,
      lifecycle: {
        readonly hookID: string
        readonly hookName: string
        readonly hookEvent: Event
        readonly toolUseID?: string
      },
      output: { readonly stdout: string; readonly stderr: string; readonly output: string },
    ) {
      yield* events.publish(SessionEvent.Hook.Progress, {
        sessionID: input.sessionID,
        timestamp: yield* DateTime.now,
        ...lifecycle,
        ...output,
      })
    })

    const publishHookResponse = Effect.fn("Hook.publishResponse")(function* (
      input: Input,
      lifecycle: {
        readonly hookID: string
        readonly hookName: string
        readonly hookEvent: Event
        readonly toolUseID?: string
      },
      execution: Execution,
    ) {
      yield* events.publish(SessionEvent.Hook.Response, {
        sessionID: input.sessionID,
        timestamp: yield* DateTime.now,
        ...lifecycle,
        output: execution.stdout + execution.stderr,
        stdout: execution.stdout,
        stderr: execution.stderr,
        exitCode: execution.exitCode,
        outcome:
          execution.outcome === "success" ? "success" : execution.outcome === "cancelled" ? "cancelled" : "error",
      })
    })

    const executeForeground = Effect.fn("Hook.executeCommand")(function* (
      hook: ConfigHook.Command,
      input: Input,
      event: Event,
      output: TaskOutput,
      control: {
        readonly onStart: () => void
        readonly onStdout: (text: string) => void
        readonly onStderr: (text: string) => void
      },
      hookIndex: number,
      pluginRoot?: string,
      skillRoot?: string,
    ) {
      const started = Date.now()
      const root = pluginRoot ?? skillRoot
      const hookRoot =
        root && process.platform === "win32" && (hook.shell ?? "bash") === "bash" ? windowsPathToPosixPath(root) : root
      const substituted = pluginRoot
        ? hook.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, () => hookRoot ?? "")
        : hook.command
      const commandText =
        process.platform === "win32" &&
        (hook.shell ?? "bash") === "bash" &&
        /\.sh(\s|$|")/.test(substituted.trim()) &&
        !substituted.trim().startsWith("bash ")
          ? `bash ${substituted}`
          : substituted
      const envFile =
        (hook.shell ?? "bash") !== "powershell" &&
        (event === "Setup" || event === "SessionStart" || event === "CwdChanged" || event === "FileChanged")
          ? yield* sessionEnvironment.hookFilePath({ sessionID: input.sessionID, event, hookIndex })
          : undefined
      const env = {
        CLAUDE_PROJECT_DIR: location.project.directory,
        CLAUDE_PLUGIN_ROOT: hookRoot,
        ...(envFile
          ? {
              CLAUDE_ENV_FILE:
                process.platform === "win32" && (hook.shell ?? "bash") === "bash"
                  ? windowsPathToPosixPath(envFile)
                  : envFile,
            }
          : {}),
      }
      const commandCwd = yield* sessionCwd
        .recover(input.sessionID, location.directory)
        .pipe(Effect.catch(() => Effect.succeed(location.directory)))
      const command = (() => {
        if ((hook.shell ?? "bash") !== "powershell") {
          const executable = process.platform === "win32" ? (Shell.gitbash() ?? which("bash")) : "/bin/sh"
          if (!executable) return
          return ChildProcess.make(commandText, [], {
            cwd: commandCwd,
            env,
            extendEnv: true,
            shell: executable,
            forceKillAfter: Duration.seconds(3),
          })
        }
        const executable = which("pwsh") ?? which("powershell") ?? which("powershell.exe")
        if (!executable) return
        return ChildProcess.make(executable, ["-NoProfile", "-NonInteractive", "-Command", commandText], {
          cwd: commandCwd,
          env,
          extendEnv: true,
          forceKillAfter: Duration.seconds(3),
        })
      })()
      if (!command)
        return {
          command: hook.command,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr:
            (hook.shell ?? "bash") === "powershell"
              ? `Failed to run: Hook "${hook.command}" has shell: 'powershell' but no PowerShell executable (pwsh or powershell) was found on PATH.`
              : `Failed to run: Hook "${hook.command}" requires bash but no Git Bash or bash executable was found on PATH.`,
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const stdoutDecoder = new TextDecoder()
      const stderrDecoder = new TextDecoder()
      const result = yield* processService
        .run(command, {
          stdin: jsonInput(input, event) + "\n",
          timeout: Duration.millis(hook.timeout ? hook.timeout * 1_000 : DEFAULT_TIMEOUT_MS),
          maxOutputBytes: 0,
          maxErrorBytes: 0,
          onStart: control.onStart,
          onStdout: (chunk) => {
            const text = stdoutDecoder.decode(chunk, { stream: true })
            if (!text) return
            output.writeStdout(text)
            control.onStdout(text)
          },
          onStderr: (chunk) => {
            const text = stderrDecoder.decode(chunk, { stream: true })
            if (!text) return
            output.writeStderr(text)
            control.onStderr(text)
          },
          signal: input.signal,
        })
        .pipe(Effect.exit)
      const stdoutTail = stdoutDecoder.decode()
      if (stdoutTail) {
        output.writeStdout(stdoutTail)
        control.onStdout(stdoutTail)
      }
      const stderrTail = stderrDecoder.decode()
      if (stderrTail) {
        output.writeStderr(stderrTail)
        control.onStderr(stderrTail)
      }
      if (Exit.isFailure(result)) {
        const failure = Cause.squash(result.cause)
        return {
          command: hook.command,
          outcome: input.signal?.aborted ? ("cancelled" as const) : ("non_blocking_error" as const),
          stdout: "",
          stderr: input.signal?.aborted
            ? "Hook cancelled"
            : `Failed to run: ${failure instanceof Error ? failure.message : String(failure)}`,
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      }
      const captured = yield* Effect.tryPromise({
        try: async () => {
          await output.flush()
          return { stdout: await output.getStdout(), stderr: output.getStderr() }
        },
        catch: (error) => error,
      }).pipe(Effect.exit)
      if (Exit.isFailure(captured))
        return {
          command: hook.command,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: `Failed to capture hook output: ${String(Cause.squash(captured.cause))}`,
          exitCode: result.value.exitCode,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const stdout = captured.value.stdout
      const stderr = captured.value.stderr
      const exitFailure =
        result.value.exitCode === 2 ||
        ((event === "WorktreeCreate" || event === "WorktreeRemove") && result.value.exitCode !== 0)
          ? {
              outcome: "blocking" as const,
              blockingError: `[${hook.command}]: ${stderr || "No stderr output"}`,
            }
          : undefined
      const parsed = parseOutput(stdout)
      if ("validationError" in parsed)
        return {
          command: hook.command,
          outcome: "non_blocking_error" as const,
          stdout,
          stderr: `JSON validation failed: ${parsed.validationError}`,
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          ...(exitFailure ? { ...exitFailure, exitCode: result.value.exitCode, stderr } : {}),
        }
      if ("json" in parsed) {
        const json =
          result.value.exitCode === 2 && (event === "Elicitation" || event === "ElicitationResult")
            ? { ...parsed.json, hookSpecificOutput: undefined }
            : parsed.json
        if (!json) return yield* Effect.die("Decoded hook JSON output is missing")
        if (json.hookSpecificOutput && json.hookSpecificOutput.hookEventName !== event)
          return {
            command: hook.command,
            outcome: "non_blocking_error" as const,
            stdout,
            stderr: `Failed to run: Hook returned incorrect event name: expected '${event}' but got '${json.hookSpecificOutput.hookEventName}'. Full stdout: ${JSON.stringify(json, null, 2)}`,
            exitCode: 1,
            durationMs: Date.now() - started,
            statusMessage: hook.statusMessage,
            ...(exitFailure ? { ...exitFailure, exitCode: result.value.exitCode, stderr } : {}),
          }
        const projected = projectSyncOutput(json)
        return {
          command: hook.command,
          ...projected,
          stdout,
          stderr,
          exitCode: result.value.exitCode,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          outsideOutput: stdout,
          ...(exitFailure
            ? { ...exitFailure, blockingError: projected.blockingError ?? exitFailure.blockingError }
            : {}),
        }
      }
      if (result.value.exitCode === 0)
        return {
          command: hook.command,
          outcome: "success" as const,
          stdout,
          stderr,
          exitCode: result.value.exitCode,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          outsideOutput: stdout,
          modelVisibleOutput: event === "SessionStart" ? stdout.trim() || undefined : undefined,
        }
      if (exitFailure)
        return {
          command: hook.command,
          ...exitFailure,
          stdout,
          stderr,
          exitCode: result.value.exitCode,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      return {
        command: hook.command,
        outcome: "non_blocking_error" as const,
        stdout,
        stderr: `Failed with non-blocking status code: ${stderr.trim() || "No stderr output"}`,
        exitCode: result.value.exitCode,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
      }
    })

    const executeCommand = Effect.fn("Hook.executeCommandHook")(function* (
      hook: ConfigHook.Command,
      input: Input,
      event: Event,
      lifecycle: {
        readonly hookID: string
        readonly hookName: string
        readonly hookEvent: Event
        readonly toolUseID?: string
      },
      hookIndex: number,
      pluginRoot?: string,
      skillRoot?: string,
    ) {
      const started = Date.now()
      const configuredAsync = hook.async === true || hook.asyncRewake === true
      const asyncRewake = hook.asyncRewake === true
      yield* publishHookStarted(input, lifecycle)
      const output = new TaskOutput(
        path.join(
          Global.Path.tmp,
          "hook-output",
          encodeURIComponent(input.sessionID).replace(/\./g, "%2E"),
          `${randomUUID()}.output`,
        ),
      )
      const launched = yield* Deferred.make<void>()
      const detected = yield* Deferred.make<void>()
      const state = { backgrounded: false, initialResponseChecked: false, firstLine: "" }
      const backgroundExecution = () => ({
        ...lifecycle,
        command: hook.command,
        outcome: "success" as const,
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
        backgrounded: true,
        asyncRewake,
      })
      const progressState = { output: "" }
      const progress = yield* Effect.sleep(Duration.seconds(1)).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              await output.flush()
              const stdout = await output.getStdout()
              const stderr = output.getStderr()
              return { stdout, stderr, output: stdout + stderr }
            },
            catch: (error) => error,
          }),
        ),
        Effect.flatMap((current) => {
          if (current.output === progressState.output) return Effect.void
          progressState.output = current.output
          return publishHookProgress(input, lifecycle, current)
        }),
        Effect.catchCause((cause) =>
          Effect.logError(`Failed to publish ${event} hook progress`, cause).pipe(
            Effect.annotateLogs({ command: hook.command, sessionID: input.sessionID }),
          ),
        ),
        Effect.forever,
        Effect.forkIn(scope, { startImmediately: true }),
      )
      const worker = yield* executeForeground(
        hook,
        input,
        event,
        output,
        {
          onStart: () => {
            if (configuredAsync) {
              state.backgrounded = true
              if (!asyncRewake) output.spillToDisk()
            }
            Deferred.doneUnsafe(launched, Effect.void)
          },
          onStdout: (text) => {
            if (configuredAsync || state.initialResponseChecked) return
            state.firstLine += text
            const firstLine = state.firstLine.split("\n", 1)[0]!.trim()
            if (!firstLine.includes("}")) return
            state.initialResponseChecked = true
            const parsed = Option.getOrUndefined(decodeJson(firstLine))
            if (!parsed || !isAsyncOutput(parsed)) return
            state.backgrounded = true
            output.spillToDisk()
            Deferred.doneUnsafe(detected, Effect.void)
          },
          onStderr: () => {},
        },
        hookIndex,
        pluginRoot,
        skillRoot,
      ).pipe(
        Effect.tap(() =>
          event === "SessionStart" || event === "Setup" || event === "CwdChanged" || event === "FileChanged"
            ? sessionEnvironment.invalidate(input.sessionID)
            : Effect.void,
        ),
        Effect.map((execution) => ({ ...execution, ...lifecycle })),
        Effect.tap((execution) => publishHookResponse(input, lifecycle, execution)),
        Effect.tap((execution) => {
          if (!state.backgrounded) return Effect.void
          const json = parseAsyncOutput(execution.stdout)
          const completed = {
            ...execution,
            ...(json ? projectSyncOutput(json) : {}),
            outcome: execution.exitCode === 0 ? ("success" as const) : ("non_blocking_error" as const),
            blockingError: undefined,
            preventContinuation: undefined,
            stopReason: undefined,
            asyncRewake,
          }
          const completion: AsyncCompletion = {
            execution: completed,
            asyncRewake,
            rewake:
              asyncRewake && execution.exitCode === 2
                ? `${event} hook blocking error from command "${hook.command}": ${execution.stderr || execution.stdout}`
                : undefined,
          }
          return (input.onAsyncComplete?.(completion) ?? Effect.void).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`Failed to complete background ${event} hook`, cause).pipe(
                Effect.annotateLogs({ command: hook.command, sessionID: input.sessionID }),
              ),
            ),
          )
        }),
        Effect.ensuring(Fiber.interrupt(progress)),
        Effect.ensuring(Effect.sync(() => output.clear())),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      const completed = Fiber.join(worker).pipe(Effect.map((execution) => ({ _tag: "completed" as const, execution })))
      if (configuredAsync) {
        const result = yield* Effect.raceFirst(
          completed,
          Deferred.await(launched).pipe(Effect.as({ _tag: "backgrounded" as const })),
        )
        if (result._tag === "completed" && !state.backgrounded) return result.execution
        return backgroundExecution()
      }
      const result = yield* Effect.raceFirst(
        completed,
        Deferred.await(detected).pipe(Effect.as({ _tag: "backgrounded" as const })),
      ).pipe(Effect.onInterrupt(() => (state.backgrounded ? Effect.void : Fiber.interrupt(worker))))
      if (result._tag === "completed" && !state.backgrounded) return result.execution
      return backgroundExecution()
    })

    const executePrompt = Effect.fn("Hook.executePromptHook")(function* (
      hook: ConfigHook.Prompt,
      input: Input,
      event: Event,
    ) {
      const started = Date.now()
      if (!input.evaluatePrompt)
        return {
          command: hook.prompt,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: "Error executing prompt hook: prompt evaluator is unavailable",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const timeout = Duration.millis((hook.timeout ?? DEFAULT_PROMPT_TIMEOUT_MS / 1_000) * 1_000)
      const controller = new AbortController()
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
      const cancelled = input.signal
        ? Effect.raceFirst(waitForAbort(input.signal), Effect.sleep(timeout))
        : Effect.sleep(timeout)
      const result = yield* raceEvaluation(
        input
          .evaluatePrompt({
            prompt: substituteArguments(hook.prompt, jsonInput(input, event)),
            model: hook.model,
            signal,
          })
          .pipe(Effect.map((response) => ({ _tag: "response" as const, response }))),
        cancelled.pipe(
          Effect.tap(() => Effect.sync(() => controller.abort())),
          Effect.as({ _tag: "cancelled" as const }),
        ),
        controller,
      ).pipe(Effect.exit)
      if (Exit.isFailure(result)) {
        if (signal.aborted)
          return {
            command: hook.prompt,
            outcome: "cancelled" as const,
            stdout: "",
            stderr: "Hook cancelled",
            exitCode: 1,
            durationMs: Date.now() - started,
            statusMessage: hook.statusMessage,
          }
        return {
          command: hook.prompt,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: `Error executing prompt hook: ${Cause.pretty(result.cause)}`,
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      }
      if (result.value._tag === "cancelled")
        return {
          command: hook.prompt,
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "Hook cancelled",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const stdout = result.value.response.trim()
      const parsed = Option.getOrUndefined(decodeJson(stdout))
      const response = parsed === undefined ? undefined : Option.getOrUndefined(decodeResponse(parsed))
      if (!response)
        return {
          command: hook.prompt,
          outcome: "non_blocking_error" as const,
          stdout,
          stderr: parsed === undefined ? "JSON validation failed" : "Schema validation failed",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (!response.ok)
        return {
          command: hook.prompt,
          outcome: "blocking" as const,
          stdout,
          stderr: "",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          blockingError: `Prompt hook condition was not met: ${response.reason}`,
          preventContinuation: event !== "SubagentStop",
          stopReason: response.reason,
        }
      return {
        command: hook.prompt,
        outcome: "success" as const,
        stdout,
        stderr: "",
        exitCode: 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
      }
    })

    const executeAgent = Effect.fn("Hook.executeAgentHook")(function* (
      hook: ConfigHook.Agent,
      input: Input,
      event: Event,
    ) {
      const started = Date.now()
      if (!input.evaluateAgent)
        return {
          command: hook.prompt,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: "Error executing agent hook: agent evaluator is unavailable",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const timeout = Duration.millis((hook.timeout ?? DEFAULT_AGENT_TIMEOUT_MS / 1_000) * 1_000)
      const controller = new AbortController()
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
      const cancelled = input.signal
        ? Effect.raceFirst(waitForAbort(input.signal), Effect.sleep(timeout))
        : Effect.sleep(timeout)
      const result = yield* raceEvaluation(
        input
          .evaluateAgent({
            prompt: substituteArguments(hook.prompt, jsonInput(input, event)),
            model: hook.model,
            signal,
            transcriptPath: input.transcriptPath ?? "",
          })
          .pipe(Effect.map((response) => ({ _tag: "response" as const, response }))),
        cancelled.pipe(
          Effect.tap(() => Effect.sync(() => controller.abort())),
          Effect.as({ _tag: "cancelled" as const }),
        ),
        controller,
      ).pipe(Effect.exit)
      if (Exit.isFailure(result)) {
        if (signal.aborted)
          return {
            command: hook.prompt,
            outcome: "cancelled" as const,
            stdout: "",
            stderr: "Hook cancelled",
            exitCode: 1,
            durationMs: Date.now() - started,
            statusMessage: hook.statusMessage,
          }
        return {
          command: hook.prompt,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: `Error executing agent hook: ${Cause.pretty(result.cause)}`,
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      }
      if (result.value._tag === "cancelled")
        return {
          command: hook.prompt,
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "Hook cancelled",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const response = Option.getOrUndefined(decodeResponse(result.value.response))
      if (!response)
        return {
          command: hook.prompt,
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "",
          exitCode: 1,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (!response.ok)
        return {
          command: hook.prompt,
          outcome: "blocking" as const,
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          blockingError: `Agent hook condition was not met: ${response.reason}`,
        }
      return {
        command: hook.prompt,
        outcome: "success" as const,
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
      }
    })

    const executeHttp = Effect.fn("Hook.executeHttpHook")(function* (
      hook: ConfigHook.Http,
      input: Input,
      event: Event,
    ) {
      const started = Date.now()
      const controller = new AbortController()
      const result = yield* Effect.tryPromise({
        try: async () => {
          const { HookHttp } = await import("./hook/http")
          return HookHttp.execute(
            hook,
            jsonInput(input, event),
            policy,
            input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
          )
        },
        catch: (error) => error,
      }).pipe(
        Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
        Effect.exit,
      )
      if (Exit.isFailure(result))
        return {
          command: hook.url,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: `Failed to run: ${String(Cause.squash(result.cause))}`,
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (result.value.aborted)
        return {
          command: hook.url,
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "Hook cancelled",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (result.value.error || !result.value.ok)
        return {
          command: hook.url,
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: result.value.error ?? `HTTP ${result.value.statusCode} from ${hook.url}`,
          exitCode: result.value.statusCode ?? 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }

      const parsed = parseHttpOutput(result.value.body)
      if ("validationError" in parsed)
        return {
          command: hook.url,
          outcome: "non_blocking_error" as const,
          stdout: result.value.body,
          stderr: `JSON validation failed: ${parsed.validationError}`,
          exitCode: result.value.statusCode ?? 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if ("async" in parsed)
        return {
          command: hook.url,
          outcome: "success" as const,
          stdout: result.value.body,
          stderr: "",
          exitCode: result.value.statusCode ?? 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
          outsideOutput: result.value.body,
        }
      if (parsed.json.hookSpecificOutput && parsed.json.hookSpecificOutput.hookEventName !== event)
        return {
          command: hook.url,
          outcome: "non_blocking_error" as const,
          stdout: result.value.body,
          stderr: `Failed to run: Hook returned incorrect event name: expected '${event}' but got '${parsed.json.hookSpecificOutput.hookEventName}'. Full stdout: ${JSON.stringify(parsed.json, null, 2)}`,
          exitCode: result.value.statusCode ?? 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      return {
        command: hook.url,
        ...projectSyncOutput(parsed.json),
        stdout: result.value.body,
        stderr: "",
        exitCode: result.value.statusCode ?? 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
        outsideOutput: result.value.body,
      }
    })

    const executeCallback = Effect.fn("Hook.executeCallbackHook")(function* (
      hook: Callback,
      input: Input,
      event: Event,
      hookIndex: number,
    ) {
      const started = Date.now()
      const controller = new AbortController()
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
      const timeout = Duration.millis((hook.timeout ?? DEFAULT_TIMEOUT_MS / 1_000) * 1_000)
      const cancelled = input.signal
        ? Effect.raceFirst(waitForAbort(input.signal), Effect.sleep(timeout))
        : Effect.sleep(timeout)
      const result = yield* raceEvaluation(
        Effect.suspend(() => {
          const output = hook.callback(structuredInput(input, event), randomUUID(), signal, hookIndex)
          if (Effect.isEffect(output)) return output
          return Effect.tryPromise({ try: () => Promise.resolve(output), catch: (error) => error })
        }).pipe(Effect.map((output) => ({ _tag: "output" as const, output }))),
        cancelled.pipe(
          Effect.tap(() => Effect.sync(() => controller.abort())),
          Effect.as({ _tag: "cancelled" as const }),
        ),
        controller,
      ).pipe(Effect.exit)
      if (Exit.isFailure(result))
        return {
          command: "callback",
          outcome: signal.aborted ? ("cancelled" as const) : ("non_blocking_error" as const),
          stdout: "",
          stderr: signal.aborted ? "Hook cancelled" : String(Cause.squash(result.cause)),
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (result.value._tag === "cancelled")
        return {
          command: "callback",
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "Hook cancelled",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const output = result.value.output
      if (isAsyncOutput(output))
        return {
          command: "callback",
          outcome: "success" as const,
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (output.hookSpecificOutput && output.hookSpecificOutput.hookEventName !== event)
        return {
          command: "callback",
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: `Failed to run: Hook returned incorrect event name: expected '${event}' but got '${output.hookSpecificOutput.hookEventName}'.`,
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      return {
        command: "callback",
        ...projectSyncOutput(output),
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
        outsideOutput: output.systemMessage,
      }
    })

    const executeFunction = Effect.fn("Hook.executeFunctionHook")(function* (hook: FunctionHook, input: Input) {
      const started = Date.now()
      if (!input.messages)
        return {
          command: "function",
          outcome: "non_blocking_error" as const,
          stdout: "",
          stderr: "Messages not provided for function hook",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      const messages = input.messages
      const controller = new AbortController()
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
      const timeout = Duration.millis(hook.timeout ?? 5_000)
      const cancelled = input.signal
        ? Effect.raceFirst(waitForAbort(input.signal), Effect.sleep(timeout))
        : Effect.sleep(timeout)
      const result = yield* raceEvaluation(
        Effect.suspend(() => {
          const passed = hook.callback(messages, signal)
          if (Effect.isEffect(passed)) return passed
          return Effect.tryPromise({ try: () => Promise.resolve(passed), catch: (error) => error })
        }).pipe(Effect.map((passed) => ({ _tag: "passed" as const, passed }))),
        cancelled.pipe(
          Effect.tap(() => Effect.sync(() => controller.abort())),
          Effect.as({ _tag: "cancelled" as const }),
        ),
        controller,
      ).pipe(Effect.exit)
      if (Exit.isFailure(result))
        return {
          command: "function",
          outcome: signal.aborted ? ("cancelled" as const) : ("non_blocking_error" as const),
          stdout: "",
          stderr: signal.aborted ? "Hook cancelled" : String(Cause.squash(result.cause)),
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      if (result.value._tag === "cancelled")
        return {
          command: "function",
          outcome: "cancelled" as const,
          stdout: "",
          stderr: "Hook cancelled",
          exitCode: 0,
          durationMs: Date.now() - started,
          statusMessage: hook.statusMessage,
        }
      return {
        command: "function",
        outcome: result.value.passed ? ("success" as const) : ("blocking" as const),
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: Date.now() - started,
        statusMessage: hook.statusMessage,
        blockingError: result.value.passed ? undefined : hook.errorMessage,
      }
    })

    const execute = (
      matched: MatchedHook,
      input: Input,
      event: Event,
      hookIndex: number,
      query?: string,
    ): Effect.Effect<Execution> => {
      const hook = matched.hook
      if (hook.type === "command") {
        const lifecycle = {
          hookID: randomUUID(),
          hookName: query ? `${event}:${query}` : event,
          hookEvent: event,
          ...(typeof input === "object" && input !== null && "toolUseID" in input && typeof input.toolUseID === "string"
            ? { toolUseID: input.toolUseID }
            : {}),
        }
        return executeCommand(hook, input, event, lifecycle, hookIndex, matched.pluginRoot, matched.skillRoot)
      }
      if (hook.type === "prompt") return executePrompt(hook, input, event)
      if (hook.type === "agent") return executeAgent(hook, input, event)
      if (hook.type === "http") {
        const lifecycle = {
          hookID: randomUUID(),
          hookName: query ? `${event}:${query}` : event,
          hookEvent: event,
          ...(typeof input === "object" && input !== null && "toolUseID" in input && typeof input.toolUseID === "string"
            ? { toolUseID: input.toolUseID }
            : {}),
        }
        return Effect.gen(function* () {
          yield* publishHookStarted(input, lifecycle)
          const execution = { ...(yield* executeHttp(hook, input, event)), ...lifecycle }
          yield* publishHookResponse(input, lifecycle, execution)
          return execution
        })
      }
      if (hook.type === "callback") return executeCallback(hook, input, event, hookIndex)
      return executeFunction(hook, input)
    }

    const run = Effect.fn("Hook.run")(function* (
      event: Event, input: Input, query?: string, selected?: ReadonlyArray<MatchedHook>,
    ) {
      const matched = selected ?? matching(event, input.sessionID, query)
      if (matched.length === 0 || input.signal?.aborted) return []
      const condition =
        matched.some((entry) => "if" in entry.hook && entry.hook.if !== undefined) && "toolName" in input
          ? yield* Effect.promise(() =>
              HookCondition.prepare(
                input.toolName,
                input.toolInput,
                sessionCwd.current(input.sessionID, location.directory),
              ),
            )
          : undefined
      const hooks = matched.filter(
        (entry) => !("if" in entry.hook) || entry.hook.if === undefined || condition?.(entry.hook.if),
      )
      if (hooks.length === 0 || input.signal?.aborted) return []
      for (const matched of hooks)
        yield* input.onProgress?.({
          command: display(matched.hook),
          statusMessage: matched.hook.statusMessage,
        }) ?? Effect.void
      const queue = yield* Queue.unbounded<Execution>()
      yield* Effect.forEach(
        hooks.entries(),
        ([hookIndex, matched]) =>
          execute(matched, input, event, hookIndex, query).pipe(
            Effect.tap((result) =>
              result.outcome === "success" ? (matched.onSuccess?.(matched.hook, result) ?? Effect.void) : Effect.void,
            ),
            Effect.flatMap((result) => Queue.offer(queue, result)),
            Effect.forkScoped,
            Effect.flatMap(Fiber.join),
          ),
        {
          concurrency: "unbounded",
          discard: true,
        },
      ).pipe(Effect.scoped)
      return yield* Queue.takeAll(queue).pipe(Effect.map((chunk) => Array.from(chunk)))
    })

    const preToolUse = Effect.fn("Hook.preToolUse")(function* (input: PreToolUseInput) {
      const executions = yield* run("PreToolUse", input, input.toolName)
      const decisions = executions.flatMap((execution) => {
        const specific = execution.hookSpecificOutput
        const decision =
          execution.exitCode === 2 && execution.outcome === "blocking"
            ? ("deny" as const)
            : specific?.hookEventName === "PreToolUse" && specific.permissionDecision
              ? specific.permissionDecision
              : execution.jsonOutput?.decision === "approve"
                ? ("allow" as const)
                : execution.jsonOutput?.decision === "block"
                  ? ("deny" as const)
                  : undefined
        return decision ? [{ decision, execution }] : []
      })
      const permissionDecision = decisions.some((item) => item.decision === "deny")
        ? ("deny" as const)
        : decisions.some((item) => item.decision === "ask")
          ? ("ask" as const)
          : decisions.some((item) => item.decision === "allow")
            ? ("allow" as const)
            : undefined
      const decisionExecution = decisions.findLast((item) => item.decision === permissionDecision)?.execution
      const prevented = executions.filter((execution) => execution.preventContinuation)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        permissionDecision,
        permissionDecisionReason:
          decisionExecution?.exitCode === 2 && decisionExecution.outcome === "blocking"
            ? decisionExecution.blockingError
            : decisionExecution?.hookSpecificOutput?.hookEventName === "PreToolUse"
              ? decisionExecution.hookSpecificOutput.permissionDecisionReason
              : decisionExecution?.jsonOutput?.reason,
        updatedInput: executions
          .flatMap((execution) =>
            execution.hookSpecificOutput?.hookEventName === "PreToolUse" &&
            execution.hookSpecificOutput.updatedInput !== undefined
              ? [execution.hookSpecificOutput.updatedInput]
              : [],
          )
          .at(-1),
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const postToolUse = Effect.fn("Hook.postToolUse")(function* (input: PostToolUseInput) {
      const executions = yield* run("PostToolUse", input, input.toolName)
      const prevented = executions.filter((execution) => execution.preventContinuation)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
        updatedMCPToolOutput: executions
          .flatMap((execution) =>
            execution.hookSpecificOutput?.hookEventName === "PostToolUse" &&
            execution.hookSpecificOutput.updatedMCPToolOutput !== undefined
              ? [execution.hookSpecificOutput.updatedMCPToolOutput]
              : [],
          )
          .at(-1),
      }
    })

    const postToolUseFailure = Effect.fn("Hook.postToolUseFailure")(function* (input: PostToolUseFailureInput) {
      const executions = yield* run("PostToolUseFailure", input, input.toolName)
      const prevented = executions.filter((execution) => execution.preventContinuation)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const permissionDenied = Effect.fn("Hook.permissionDenied")(function* (input: PermissionDeniedInput) {
      const executions = yield* run("PermissionDenied", input, input.toolName)
      return {
        executions,
        retry: executions.some(
          (execution) =>
            execution.hookSpecificOutput?.hookEventName === "PermissionDenied" &&
            execution.hookSpecificOutput.retry === true,
        ),
      }
    })

    const notification = Effect.fn("Hook.notification")(function* (input: NotificationInput) {
      const executions = yield* run("Notification", input, input.notificationType)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: false,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const setup = Effect.fn("Hook.setup")(function* (input: SetupInput) {
      const executions = yield* run("Setup", input, input.trigger)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: false,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const stopFailure = Effect.fn("Hook.stopFailure")(function* (input: StopFailureInput) {
      yield* run("StopFailure", input, input.error)
    })

    const subagentStart = Effect.fn("Hook.subagentStart")(function* (input: SubagentStartInput) {
      const executions = yield* run("SubagentStart", input, input.agentType)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: false,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const subagentStop = Effect.fn("Hook.subagentStop")(function* (input: SubagentStopInput) {
      const executions = yield* run("SubagentStop", input, input.agentType)
      const prevented = executions.filter((execution) => execution.preventContinuation)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        aborted: input.signal?.aborted === true,
      }
    })

    const sessionEnd = Effect.fn("Hook.sessionEnd")(function* (input: SessionEndInput) {
      yield* run("SessionEnd", input, input.reason)
    })

    const configChange = Effect.fn("Hook.configChange")(function* (input: ConfigChangeInput) {
      const executions = yield* run("ConfigChange", input, input.source)
      return {
        executions,
        blockingErrors:
          input.source === "policy_settings"
            ? []
            : executions.flatMap((execution) =>
                execution.blockingError === undefined ? [] : [execution.blockingError],
              ),
      }
    })

    const instructionsLoaded = Effect.fn("Hook.instructionsLoaded")(function* (input: InstructionsLoadedInput) {
      yield* run("InstructionsLoaded", input, input.loadReason)
    })

    const environmentHookResult = (executions: ReadonlyArray<Execution>): EnvironmentHookResult => ({
      executions,
      watchPaths: executions.flatMap((execution) =>
        execution.hookSpecificOutput?.hookEventName === "CwdChanged" ||
        execution.hookSpecificOutput?.hookEventName === "FileChanged"
          ? (execution.hookSpecificOutput.watchPaths ?? [])
          : [],
      ),
      systemMessages: executions.flatMap((execution) =>
        execution.outsideOutput === undefined || execution.outsideOutput.trim() === "" ? [] : [execution.outsideOutput],
      ),
    })

    const cwdChanged = Effect.fn("Hook.cwdChanged")(function* (input: CwdChangedInput) {
      return environmentHookResult(yield* run("CwdChanged", input))
    })

    const elicitationResult = (executions: ReadonlyArray<Execution>): ElicitationHookResult => ({
      executions,
      blockingErrors: executions.flatMap((execution) =>
        execution.blockingError === undefined ? [] : [execution.blockingError],
      ),
      response: executions
        .flatMap((execution) => {
          const specific = execution.hookSpecificOutput
          if (specific?.hookEventName !== "Elicitation" && specific?.hookEventName !== "ElicitationResult") return []
          if (specific.action === undefined) return []
          return [{ action: specific.action, content: specific.content }]
        })
        .at(-1),
    })

    const elicitation = Effect.fn("Hook.elicitation")(function* (input: ElicitationInput) {
      return elicitationResult(yield* run("Elicitation", input, input.serverName))
    })

    const elicitationResultHook = Effect.fn("Hook.elicitationResult")(function* (input: ElicitationResultInput) {
      return elicitationResult(yield* run("ElicitationResult", input, input.serverName))
    })

    const fileChanged = Effect.fn("Hook.fileChanged")(function* (input: FileChangedInput) {
      return environmentHookResult(yield* run("FileChanged", input))
    })

    const worktreeCreate = Effect.fn("Hook.worktreeCreate")(function* (input: WorktreeCreateInput) {
      const executions = yield* run("WorktreeCreate", input)
      return {
        executions,
        worktreePath: executions
          .flatMap((execution) =>
            execution.outcome !== "success"
              ? []
              : execution.hookSpecificOutput?.hookEventName === "WorktreeCreate"
                ? [execution.hookSpecificOutput.worktreePath]
                : execution.outcome === "success" && execution.stdout.trim() && !execution.stdout.trim().startsWith("{")
                  ? [
                      execution.stdout
                        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
                        .split(/\r?\n/)
                        .map((line) => line.trim())
                        .filter(Boolean)
                        .at(-1)!,
                    ]
                  : [],
          )
          .at(-1),
      }
    })

    const worktreeRemove = Effect.fn("Hook.worktreeRemove")(function* (input: WorktreeRemoveInput) {
      return yield* run("WorktreeRemove", input)
    })

    const teammateIdle = Effect.fn("Hook.teammateIdle")(function* (input: TeammateIdleInput) {
      const executions = yield* run("TeammateIdle", input)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
      }
    })

    const permissionRequest = Effect.fn("Hook.permissionRequest")(function* (input: PermissionRequestInput) {
      const executions = yield* run("PermissionRequest", input, input.toolName)
      return {
        executions,
        decision: executions
          .flatMap((execution) =>
            execution.hookSpecificOutput?.hookEventName === "PermissionRequest"
              ? [execution.hookSpecificOutput.decision]
              : [],
          )
          .at(-1),
      }
    })

    const userPromptSubmit = Effect.fn("Hook.userPromptSubmit")(function* (
      input: UserPromptSubmitInput, selected?: ReadonlyArray<MatchedHook>,
    ) {
      const executions = yield* run("UserPromptSubmit", input, undefined, selected)
      const prevented = executions.filter((execution) => execution.preventContinuation)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
        preventContinuation: prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
      }
    })

    const stop = Effect.fn("Hook.stop")(function* (input: StopInput) {
      const executions = yield* run("Stop", input)
      const aborted = input.signal?.aborted === true
      const prevented = executions.filter((result) => result.preventContinuation)
      return {
        executions,
        blockingErrors:
          aborted || prevented.length > 0
            ? []
            : executions.flatMap((result) => (result.blockingError === undefined ? [] : [result.blockingError])),
        preventContinuation: aborted || prevented.length > 0,
        stopReason: prevented.at(-1)?.stopReason,
        aborted,
      }
    })

    const displayMessage = (event: "PreCompact" | "PostCompact", execution: Execution) => {
      const output = (execution.outcome === "success" ? execution.outsideOutput : execution.stderr)?.trim() ?? ""
      const status = execution.outcome === "success" ? "completed successfully" : "failed"
      return `${event} [${execution.command}] ${status}${output ? `: ${output}` : ""}`
    }

    const preCompact = Effect.fn("Hook.preCompact")(function* (input: PreCompactInput) {
      const executions = yield* run("PreCompact", input, input.trigger)
      const successfulOutputs = executions.flatMap((execution) => {
        if (execution.outcome !== "success") return []
        const output = execution.outsideOutput?.trim() ?? ""
        return output ? [output] : []
      })
      return {
        executions,
        newCustomInstructions: successfulOutputs.length > 0 ? successfulOutputs.join("\n\n") : undefined,
        userDisplayMessage:
          executions.length > 0
            ? executions.map((execution) => displayMessage("PreCompact", execution)).join("\n")
            : undefined,
      }
    })

    const postCompact = Effect.fn("Hook.postCompact")(function* (input: PostCompactInput) {
      const executions = yield* run("PostCompact", input, input.trigger)
      return {
        executions,
        userDisplayMessage:
          executions.length > 0
            ? executions.map((execution) => displayMessage("PostCompact", execution)).join("\n")
            : undefined,
      }
    })

    const sessionStart = Effect.fn("Hook.sessionStart")(function* (input: SessionStartInput) {
      const executions = yield* run("SessionStart", input, input.source)
      return {
        executions,
        additionalContexts: executions.flatMap((execution) =>
          execution.additionalContext === undefined ? [] : [execution.additionalContext],
        ),
        initialUserMessage: executions
          .flatMap((execution) => (execution.initialUserMessage === undefined ? [] : [execution.initialUserMessage]))
          .at(-1),
        watchPaths: executions.flatMap((execution) => execution.watchPaths ?? []),
      }
    })

    const taskCreated = Effect.fn("Hook.taskCreated")(function* (input: TaskCreatedInput) {
      const executions = yield* run("TaskCreated", input)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
      }
    })

    const taskCompleted = Effect.fn("Hook.taskCompleted")(function* (input: TaskCompletedInput) {
      const executions = yield* run("TaskCompleted", input)
      return {
        executions,
        blockingErrors: executions.flatMap((execution) =>
          execution.blockingError === undefined ? [] : [execution.blockingError],
        ),
      }
    })

    const addSession = Effect.fn("Hook.addSession")((input: SessionHookInput) =>
      Effect.sync(() => session.set(input.sessionID, [...(session.get(input.sessionID) ?? []), input])),
    )
    const removeSession = Effect.fn("Hook.removeSession")(
      (input: Pick<SessionHookInput, "sessionID" | "hook" | "event">) =>
        Effect.sync(() => {
          const current = (session.get(input.sessionID) ?? []).filter(
            (entry) =>
              !equal(entry.hook, input.hook) || (input.event !== undefined && (entry.event ?? "Stop") !== input.event),
          )
          if (current.length === 0) {
            session.delete(input.sessionID)
            return
          }
          session.set(input.sessionID, current)
        }),
    )
    const clearSession = Effect.fn("Hook.clearSession")((sessionID: SessionSchema.ID) =>
      Effect.sync(() => session.delete(sessionID)),
    )
    const register = Effect.fn("Hook.register")((input: RegisteredHookInput) =>
      Effect.sync(() => {
        const id = randomUUID()
        registered.set(id, input)
        return id
      }),
    )
    const unregister = Effect.fn("Hook.unregister")((id: string) => Effect.sync(() => registered.delete(id)))
    const addFunction = Effect.fn("Hook.addFunction")(
      (input: Omit<SessionHookInput, "hook"> & Omit<FunctionHook, "type" | "id"> & { readonly id?: string }) =>
        Effect.sync(() => {
          const id = input.id || `function-hook-${Date.now()}-${Math.random()}`
          session.set(input.sessionID, [
            ...(session.get(input.sessionID) ?? []),
            {
              sessionID: input.sessionID,
              matcher: input.matcher,
              skillRoot: input.skillRoot,
              onSuccess: input.onSuccess,
              hook: {
                type: "function",
                id,
                timeout: input.timeout || 5_000,
                callback: input.callback,
                errorMessage: input.errorMessage,
                statusMessage: input.statusMessage,
              },
            },
          ])
          return id
        }),
    )
    const removeFunction = Effect.fn("Hook.removeFunction")(
      (input: { readonly sessionID: SessionSchema.ID; readonly id: string }) =>
        Effect.sync(() => {
          const current = (session.get(input.sessionID) ?? []).filter(
            (entry) => entry.hook.type !== "function" || entry.hook.id !== input.id,
          )
          if (current.length === 0) {
            session.delete(input.sessionID)
            return
          }
          session.set(input.sessionID, current)
        }),
    )
    return Service.of({
      hasWorktreeCreate: (sessionID) => matching("WorktreeCreate", sessionID).length > 0,
      hasInstructionsLoaded: (sessionID) => matching("InstructionsLoaded", sessionID).length > 0,
      get hasStop() {
        if (disabled) return false
        return (
          configured("Stop").length > 0 ||
          Array.from(registered.values()).some((entry) => (entry.event ?? "Stop") === "Stop") ||
          Array.from(session.values()).some((entries) => entries.some((entry) => (entry.event ?? "Stop") === "Stop"))
        )
      },
      preToolUse,
      postToolUse,
      postToolUseFailure,
      permissionDenied,
      notification,
      setup,
      stopFailure,
      subagentStart,
      subagentStop,
      sessionEnd,
      configChange,
      instructionsLoaded,
      cwdChanged,
      elicitation,
      elicitationResult: elicitationResultHook,
      fileChanged,
      worktreeCreate,
      worktreeRemove,
      teammateIdle,
      permissionRequest,
      userPromptSubmit,
      userPromptSubmitWithHistory: (input, history) => Effect.suspend(() => {
        const selected = matching("UserPromptSubmit", input.sessionID)
        // Only programmatic function hooks receive the conversation. Select once
        // so a registration change during the read cannot change its audience.
        if (!input.signal?.aborted && selected.some((entry) => entry.hook.type === "function"))
          return history.pipe(Effect.flatMap((messages) => userPromptSubmit({ ...input, messages }, selected)))
        return userPromptSubmit(input, selected)
      }),
      stop,
      preCompact,
      postCompact,
      sessionStart,
      taskCreated,
      taskCompleted,
      addSession,
      removeSession,
      clearSession,
      register,
      unregister,
      addFunction,
      removeFunction,
    })
  }),
)

export const locationLayer = layer

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Location.node, AppProcess.node, EventV2.node, SessionEnvironment.node, SessionCwd.node],
})
