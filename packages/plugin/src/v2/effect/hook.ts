import type { Effect, Scope } from "effect"
import type { Registration } from "./registration.js"

type BaseInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly agent_id?: string
  readonly agent_type?: string
}

export type PreToolUseInput = BaseInput & {
  readonly hook_event_name: "PreToolUse"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
}

export type PostToolUseInput = BaseInput & {
  readonly hook_event_name: "PostToolUse"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_response: unknown
  readonly tool_use_id: string
}

export type PostToolUseFailureInput = BaseInput & {
  readonly hook_event_name: "PostToolUseFailure"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
  readonly error: string
  readonly is_interrupt?: boolean
}

export type PermissionDeniedInput = BaseInput & {
  readonly hook_event_name: "PermissionDenied"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly tool_use_id: string
  readonly reason: string
}

export type NotificationInput = BaseInput & {
  readonly hook_event_name: "Notification"
  readonly message: string
  readonly title?: string
  readonly notification_type: string
}

export type SetupInput = BaseInput & {
  readonly hook_event_name: "Setup"
  readonly trigger: "init" | "maintenance"
}

export type StopFailureInput = BaseInput & {
  readonly hook_event_name: "StopFailure"
  readonly error: string
  readonly error_details?: string
  readonly last_assistant_message?: string
}

export type SubagentStartInput = BaseInput & {
  readonly hook_event_name: "SubagentStart"
  readonly agent_id: string
  readonly agent_type: string
}

export type SubagentStopInput = BaseInput & {
  readonly hook_event_name: "SubagentStop"
  readonly stop_hook_active: boolean
  readonly agent_id: string
  readonly agent_transcript_path: string
  readonly agent_type: string
  readonly last_assistant_message?: string
}

export type SessionEndInput = BaseInput & {
  readonly hook_event_name: "SessionEnd"
  readonly reason: "clear" | "resume" | "logout" | "prompt_input_exit" | "other" | "bypass_permissions_disabled"
}

export type ConfigChangeInput = BaseInput & {
  readonly hook_event_name: "ConfigChange"
  readonly source: "user_settings" | "project_settings" | "local_settings" | "policy_settings" | "skills"
  readonly file_path?: string
}

export type InstructionsLoadedInput = BaseInput & {
  readonly hook_event_name: "InstructionsLoaded"
  readonly file_path: string
  readonly memory_type: "User" | "Project" | "Local" | "Managed"
  readonly load_reason: "session_start" | "nested_traversal" | "path_glob_match" | "include" | "compact"
  readonly globs?: ReadonlyArray<string>
  readonly trigger_file_path?: string
  readonly parent_file_path?: string
}

export type CwdChangedInput = BaseInput & {
  readonly hook_event_name: "CwdChanged"
  readonly old_cwd: string
  readonly new_cwd: string
}

export type ElicitationInput = BaseInput & {
  readonly hook_event_name: "Elicitation"
  readonly mcp_server_name: string
  readonly message: string
  readonly mode?: "form" | "url"
  readonly url?: string
  readonly elicitation_id?: string
  readonly requested_schema?: Readonly<Record<string, unknown>>
}

export type ElicitationResultInput = BaseInput & {
  readonly hook_event_name: "ElicitationResult"
  readonly mcp_server_name: string
  readonly elicitation_id?: string
  readonly mode?: "form" | "url"
  readonly action: "accept" | "decline" | "cancel"
  readonly content?: Readonly<Record<string, unknown>>
}

export type FileChangedInput = BaseInput & {
  readonly hook_event_name: "FileChanged"
  readonly file_path: string
  readonly event: "change" | "add" | "unlink"
}

export type WorktreeCreateInput = BaseInput & {
  readonly hook_event_name: "WorktreeCreate"
  readonly name: string
}

export type WorktreeRemoveInput = BaseInput & {
  readonly hook_event_name: "WorktreeRemove"
  readonly worktree_path: string
}

export type TeammateIdleInput = BaseInput & {
  readonly hook_event_name: "TeammateIdle"
  readonly teammate_name: string
  readonly team_name: string
}

export type PermissionRequestInput = BaseInput & {
  readonly hook_event_name: "PermissionRequest"
  readonly tool_name: string
  readonly tool_input: unknown
  readonly permission_suggestions?: ReadonlyArray<PermissionUpdate>
}

export type UserPromptSubmitInput = BaseInput & {
  readonly hook_event_name: "UserPromptSubmit"
  readonly prompt: string
}

export type StopInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "Stop"
  readonly stop_hook_active: boolean
  readonly last_assistant_message?: string
}

export type PreCompactInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "PreCompact"
  readonly trigger: "manual" | "auto"
  readonly custom_instructions: string | null
}

export type PostCompactInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "PostCompact"
  readonly trigger: "manual" | "auto"
  readonly compact_summary: string
}

export type SessionStartInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "SessionStart"
  readonly source: "startup" | "resume" | "clear" | "compact"
  readonly agent_type?: string
  readonly model?: string
}

export type TaskCreatedInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "TaskCreated"
  readonly task_id: string
  readonly task_subject: string
  readonly task_description?: string
  readonly teammate_name?: string
  readonly team_name?: string
}

export type TaskCompletedInput = {
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode?: string
  readonly hook_event_name: "TaskCompleted"
  readonly task_id: string
  readonly task_subject: string
  readonly task_description?: string
  readonly teammate_name?: string
  readonly team_name?: string
}

export type Input =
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

type CallbackFunction = {
  bivarianceHack(
    input: Input,
    toolUseID: string | null,
    signal: AbortSignal | undefined,
    hookIndex?: number,
  ): SyncOutput | AsyncOutput | Promise<SyncOutput | AsyncOutput> | Effect.Effect<SyncOutput | AsyncOutput, unknown>
}["bivarianceHack"]

export type SyncOutput = {
  readonly continue?: boolean
  readonly suppressOutput?: boolean
  readonly stopReason?: string
  readonly decision?: "approve" | "block"
  readonly reason?: string
  readonly systemMessage?: string
  readonly hookSpecificOutput?: HookSpecificOutput
}

export type PermissionUpdateDestination = "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg"

export type PermissionUpdate =
  | {
      readonly type: "addRules" | "replaceRules" | "removeRules"
      readonly rules: ReadonlyArray<{ readonly toolName: string; readonly ruleContent?: string }>
      readonly behavior: "allow" | "deny" | "ask"
      readonly destination: PermissionUpdateDestination
    }
  | {
      readonly type: "setMode"
      readonly mode: "acceptEdits" | "bypassPermissions" | "default" | "dontAsk" | "plan"
      readonly destination: PermissionUpdateDestination
    }
  | {
      readonly type: "addDirectories" | "removeDirectories"
      readonly directories: ReadonlyArray<string>
      readonly destination: PermissionUpdateDestination
    }

export type HookSpecificOutput =
  | {
      readonly hookEventName: "PreToolUse"
      readonly permissionDecision?: "allow" | "deny" | "ask"
      readonly permissionDecisionReason?: string
      readonly updatedInput?: Readonly<Record<string, unknown>>
      readonly additionalContext?: string
    }
  | { readonly hookEventName: "UserPromptSubmit"; readonly additionalContext?: string }
  | {
      readonly hookEventName: "SessionStart"
      readonly additionalContext?: string
      readonly initialUserMessage?: string
      readonly watchPaths?: ReadonlyArray<string>
    }
  | { readonly hookEventName: "Setup"; readonly additionalContext?: string }
  | { readonly hookEventName: "SubagentStart"; readonly additionalContext?: string }
  | {
      readonly hookEventName: "PostToolUse"
      readonly additionalContext?: string
      readonly updatedMCPToolOutput?: unknown
    }
  | { readonly hookEventName: "PostToolUseFailure"; readonly additionalContext?: string }
  | { readonly hookEventName: "PermissionDenied"; readonly retry?: boolean }
  | { readonly hookEventName: "Notification"; readonly additionalContext?: string }
  | {
      readonly hookEventName: "PermissionRequest"
      readonly decision:
        | {
            readonly behavior: "allow"
            readonly updatedInput?: Readonly<Record<string, unknown>>
            readonly updatedPermissions?: ReadonlyArray<PermissionUpdate>
          }
        | { readonly behavior: "deny"; readonly message?: string; readonly interrupt?: boolean }
    }
  | {
      readonly hookEventName: "Elicitation" | "ElicitationResult"
      readonly action?: "accept" | "decline" | "cancel"
      readonly content?: Readonly<Record<string, unknown>>
    }
  | { readonly hookEventName: "CwdChanged" | "FileChanged"; readonly watchPaths?: ReadonlyArray<string> }
  | { readonly hookEventName: "WorktreeCreate"; readonly worktreePath: string }

export type AsyncOutput = {
  readonly async: true
  readonly asyncTimeout?: number
}

export type Callback = {
  readonly type: "callback"
  readonly callback: CallbackFunction
  readonly timeout?: number
  readonly internal?: boolean
}

export type Matcher = {
  readonly matcher?: string
  readonly hooks: ReadonlyArray<Callback>
}

export type Hooks = {
  readonly PreToolUse?: ReadonlyArray<Matcher>
  readonly PostToolUse?: ReadonlyArray<Matcher>
  readonly PostToolUseFailure?: ReadonlyArray<Matcher>
  readonly PermissionDenied?: ReadonlyArray<Matcher>
  readonly Notification?: ReadonlyArray<Matcher>
  readonly Setup?: ReadonlyArray<Matcher>
  readonly StopFailure?: ReadonlyArray<Matcher>
  readonly SubagentStart?: ReadonlyArray<Matcher>
  readonly SubagentStop?: ReadonlyArray<Matcher>
  readonly SessionEnd?: ReadonlyArray<Matcher>
  readonly ConfigChange?: ReadonlyArray<Matcher>
  readonly InstructionsLoaded?: ReadonlyArray<Matcher>
  readonly Elicitation?: ReadonlyArray<Matcher>
  readonly ElicitationResult?: ReadonlyArray<Matcher>
  readonly CwdChanged?: ReadonlyArray<Matcher>
  readonly FileChanged?: ReadonlyArray<Matcher>
  readonly WorktreeCreate?: ReadonlyArray<Matcher>
  readonly WorktreeRemove?: ReadonlyArray<Matcher>
  readonly TeammateIdle?: ReadonlyArray<Matcher>
  readonly PermissionRequest?: ReadonlyArray<Matcher>
  readonly UserPromptSubmit?: ReadonlyArray<Matcher>
  readonly Stop?: ReadonlyArray<Matcher>
  readonly PreCompact?: ReadonlyArray<Matcher>
  readonly PostCompact?: ReadonlyArray<Matcher>
  readonly SessionStart?: ReadonlyArray<Matcher>
  readonly TaskCreated?: ReadonlyArray<Matcher>
  readonly TaskCompleted?: ReadonlyArray<Matcher>
}

export interface HookDomain {
  readonly register: (hooks: Hooks) => Effect.Effect<Registration, never, Scope.Scope>
}
