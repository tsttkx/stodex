// Re-export core message types from @ant/model-provider
// This file adds UI-specific types on top of the base types.
export type {
  MessageType,
  ContentItem,
  MessageContent,
  TypedMessageContent,
  Message,
  AssistantMessage,
  AttachmentMessage,
  ProgressMessage,
  UserMessage,
  NormalizedUserMessage,
  RequestStartEvent,
  StreamEvent,
  TombstoneMessage,
  ToolUseSummaryMessage,
  MessageOrigin,
  NormalizedAssistantMessage,
  NormalizedMessage,
  PartialCompactDirection,
  StopHookInfo,
  GroupedToolUseMessage,
  CollapsibleMessage,
  HookResultMessage,
} from '@ant/model-provider'

// Both migrated UI trees render the same system-message payloads.
export type {
  CompactMetadata,
  SystemLocalCommandMessage,
  SystemMessage,
  SystemCompactBoundaryMessage,
  SystemAPIErrorMessage,
  SystemFileSnapshotMessage,
  SystemAgentsKilledMessage,
  SystemApiMetricsMessage,
  SystemAwaySummaryMessage,
  SystemBridgeStatusMessage,
  SystemInformationalMessage,
  SystemMemorySavedMessage,
  SystemMessageLevel,
  SystemMicrocompactBoundaryMessage,
  SystemPermissionRetryMessage,
  SystemScheduledTaskFireMessage,
  SystemStopHookSummaryMessage,
  SystemTurnDurationMessage,
  SystemThinkingMessage,
} from '../../src-claude/types/message.js'

export type { RenderableMessage, CollapsedReadSearchGroup } from '../../src-claude/types/message.js'
