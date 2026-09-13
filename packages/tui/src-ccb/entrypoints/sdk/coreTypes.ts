// SDK Core Types - Common serializable types used by both SDK consumers and SDK builders.
//
// Types are generated from Zod schemas in coreSchemas.ts.
// To modify types:
// 1. Edit Zod schemas in coreSchemas.ts
// 2. Run: bun scripts/generate-sdk-types.ts
//
// Schemas are available in coreSchemas.ts for runtime validation but are not
// part of the public API.

// Re-export sandbox types for SDK consumers
export type {
  SandboxFilesystemConfig,
  SandboxIgnoreViolations,
  SandboxNetworkConfig,
  SandboxSettings,
} from '../sandboxTypes.js'
// Re-export all generated types
export * from './coreTypes.generated.js'

import type { z } from 'zod/v4'
import type { HookInputSchema, HookJSONOutputSchema, PermissionResultSchema, PermissionUpdateSchema, SyncHookJSONOutputSchema } from './coreSchemas.js'

// Use the existing validators at the TUI boundary: the copied generated
// permission placeholders do not describe the updates emitted by hooks.
export type PermissionUpdate = z.infer<ReturnType<typeof PermissionUpdateSchema>>
export type PermissionResult = z.infer<ReturnType<typeof PermissionResultSchema>>
export type HookInput = z.infer<ReturnType<typeof HookInputSchema>>
export type SyncHookJSONOutput = z.infer<ReturnType<typeof SyncHookJSONOutputSchema>>
export type HookJSONOutput = z.infer<ReturnType<typeof HookJSONOutputSchema>>
export type PreToolUseHookInput = Extract<HookInput, { hook_event_name: 'PreToolUse' }>
export type PostToolUseHookInput = Extract<HookInput, { hook_event_name: 'PostToolUse' }>
export type PostToolUseFailureHookInput = Extract<HookInput, { hook_event_name: 'PostToolUseFailure' }>
export type PermissionRequestHookInput = Extract<HookInput, { hook_event_name: 'PermissionRequest' }>
export type PermissionDeniedHookInput = Extract<HookInput, { hook_event_name: 'PermissionDenied' }>
export type NotificationHookInput = Extract<HookInput, { hook_event_name: 'Notification' }>
export type UserPromptSubmitHookInput = Extract<HookInput, { hook_event_name: 'UserPromptSubmit' }>
export type SessionStartHookInput = Extract<HookInput, { hook_event_name: 'SessionStart' }>
export type SessionEndHookInput = Extract<HookInput, { hook_event_name: 'SessionEnd' }>
export type SetupHookInput = Extract<HookInput, { hook_event_name: 'Setup' }>
export type StopHookInput = Extract<HookInput, { hook_event_name: 'Stop' }>
export type StopFailureHookInput = Extract<HookInput, { hook_event_name: 'StopFailure' }>
export type SubagentStartHookInput = Extract<HookInput, { hook_event_name: 'SubagentStart' }>
export type SubagentStopHookInput = Extract<HookInput, { hook_event_name: 'SubagentStop' }>
export type PreCompactHookInput = Extract<HookInput, { hook_event_name: 'PreCompact' }>
export type PostCompactHookInput = Extract<HookInput, { hook_event_name: 'PostCompact' }>
export type TeammateIdleHookInput = Extract<HookInput, { hook_event_name: 'TeammateIdle' }>
export type TaskCreatedHookInput = Extract<HookInput, { hook_event_name: 'TaskCreated' }>
export type TaskCompletedHookInput = Extract<HookInput, { hook_event_name: 'TaskCompleted' }>
export type ElicitationHookInput = Extract<HookInput, { hook_event_name: 'Elicitation' }>
export type ElicitationResultHookInput = Extract<HookInput, { hook_event_name: 'ElicitationResult' }>
export type ConfigChangeHookInput = Extract<HookInput, { hook_event_name: 'ConfigChange' }>
export type InstructionsLoadedHookInput = Extract<HookInput, { hook_event_name: 'InstructionsLoaded' }>
export type CwdChangedHookInput = Extract<HookInput, { hook_event_name: 'CwdChanged' }>
export type FileChangedHookInput = Extract<HookInput, { hook_event_name: 'FileChanged' }>

// Re-export utility types that can't be expressed as Zod schemas
export type { NonNullableUsage } from './sdkUtilityTypes.js'

// Const arrays for runtime usage
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
  'PermissionDenied',
  'Setup',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'Elicitation',
  'ElicitationResult',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
] as const

export const EXIT_REASONS = [
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'other',
  'bypass_permissions_disabled',
] as const
