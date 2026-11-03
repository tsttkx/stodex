// Claude Code's UI message contract. This is the pure type boundary copied
// from CCB's model-provider contract; Stodex adapts its durable messages into
// this shape before rendering Claude's components.
import type { UUID } from 'crypto'
import type { ReactNode } from 'react'
import type {
  ContentBlock,
  ContentBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { BetaRawMessageStreamEvent, BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { APIError } from '@anthropic-ai/sdk'
import type { GoalCompletion } from '../../src-ink/goal-completion.js'
import type { Attachment } from './attachment.js'
import type { HookProgress } from './hooks.js'
import type { ConnectorTextBlock } from './connectorText.js'
import type { AdvisorBlock } from '../utils/advisor.js'
import type { CommitKind, BranchAction, PrAction } from './gitOperation.js'
export type { CommitKind, BranchAction, PrAction } from './gitOperation.js'

export type MessageType =
  | 'user'
  | 'assistant'
  | 'system'
  | 'attachment'
  | 'progress'
  | 'grouped_tool_use'
  | 'collapsed_read_search'

export type ContentItem = ContentBlockParam | ContentBlock | ConnectorTextBlock | AdvisorBlock
export type MessageContent = string | ContentItem[]
export type TypedMessageContent = ContentItem[]

type MessageBase = {
  type: MessageType
  uuid: UUID
  timestamp?: string
  isMeta?: boolean
  isCompactSummary?: boolean
  toolUseResult?: unknown
  isVisibleInTranscriptOnly?: boolean
  attachment?: {
    type: string
    toolUseID?: string
    [key: string]: unknown
  }
  message?: {
    role?: string
    id?: string
    usage?: BetaUsage | Record<string, unknown>
    [key: string]: unknown
  }
  [key: string]: unknown
}

export type Message =
  | AssistantMessage
  | UserMessage
  | SystemMessage
  | AttachmentMessage
  | ProgressMessage
  | GroupedToolUseMessage
  | CollapsedReadSearchGroup

export type AssistantMessage = MessageBase & {
  type: 'assistant'
  advisorModel?: string
  requestId?: string
  isApiErrorMessage?: boolean
  isSynthetic?: boolean
  message: NonNullable<MessageBase['message']> & { content: TypedMessageContent }
}
export type AttachmentMessage<T = Attachment> = MessageBase & {
  type: 'attachment'
  attachment: T
}
export type ProgressMessage<T = unknown> = MessageBase & { type: 'progress'; data: T }
type SystemMessageBase = MessageBase & {
  type: 'system'
  message?: never
  attachment?: never
  content?: string
  level?: SystemMessageLevel
}
export type SystemLocalCommandMessage = SystemMessageBase & { subtype: 'local_command'; content: string }
export type SystemMessage =
  | SystemLocalCommandMessage
  | (SystemMessageBase & { subtype: 'local_ui'; element: ReactNode })
  | SystemCompactMarkerMessage
  | SystemAPIErrorMessage
  | SystemFileSnapshotMessage
  | SystemAgentsKilledMessage
  | SystemApiMetricsMessage
  | SystemAwaySummaryMessage
  | SystemBridgeStatusMessage
  | SystemInformationalMessage
  | SystemMemorySavedMessage
  | SystemMicrocompactBoundaryMessage
  | SystemPermissionRetryMessage
  | SystemScheduledTaskFireMessage
  | SystemTurnDurationMessage
  | SystemThinkingMessage
  | SystemStopHookSummaryMessage
  | (SystemMessageBase & { subtype: 'completed_turn'; durationMs: number; completedAt: number })
  | (SystemMessageBase & { subtype: 'turn_recap'; content: string })
  | (SystemMessageBase & { subtype: 'goal_completed'; goalCompletion: GoalCompletion })
export type UserMessage = MessageBase & {
  type: 'user'
  planContent?: string
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: PartialCompactDirection
  }
  sourceToolAssistantUUID?: UUID
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  message: NonNullable<MessageBase['message']> & { content: string | TypedMessageContent }
  imagePasteIds?: number[]
}
export type NormalizedUserMessage = UserMessage & { message: { content: TypedMessageContent } }
export type RequestStartEvent = { type: 'stream_request_start' }
export type StreamEvent = { type: 'stream_event'; event: BetaRawMessageStreamEvent; ttftMs?: number }
// Stodex's display-only compaction marker does not carry the provider's replay metadata.
type SystemCompactMarkerMessage = SystemMessageBase & {
  subtype: 'compact_boundary'
  content: string
  compactResult?: { id: string; summary: string; auto?: boolean }
  compactMetadata?: CompactMetadata
}
export type SystemCompactBoundaryMessage = SystemCompactMarkerMessage & { compactMetadata: CompactMetadata }
export type TombstoneMessage = { type: 'tombstone'; message: Message }
export type ToolUseSummaryMessage = {
  type: 'tool_use_summary'
  summary: string
  precedingToolUseIds: string[]
  uuid: UUID
  timestamp: string
}
// Queued messages use structured provenance; older continuation events use string tags.
export type MessageOrigin = string | { kind: string; server?: string }
export type CompactMetadata = Record<string, unknown> & {
  preCompactDiscoveredTools?: string[]
  preservedSegment?: { headUuid: UUID; tailUuid: UUID; anchorUuid: UUID }
}
export type SystemAPIErrorMessage = SystemMessageBase & {
  subtype: 'api_error'
  error: APIError
  cause?: Error
  retryInMs: number
  retryAttempt: number
  maxRetries: number
}
export type SystemFileSnapshotMessage = SystemMessageBase & {
  subtype: 'file_snapshot'
  content: string
  snapshotFiles: { key: string; path: string; content: string }[]
}
export type NormalizedAssistantMessage<T extends ContentItem = ContentItem> = AssistantMessage & {
  message: { content: T[] }
}
export type NormalizedMessage = Exclude<Message, UserMessage> | NormalizedUserMessage
export type PartialCompactDirection = string

export type StopHookInfo = {
  command?: string
  durationMs?: number
  [key: string]: unknown
}

export type SystemAgentsKilledMessage = SystemMessageBase & { subtype: 'agents_killed' }
export type SystemApiMetricsMessage = SystemMessageBase & {
  subtype: 'api_metrics'
  ttftMs: number
  otps: number
  isP50?: boolean
  hookDurationMs?: number
  turnDurationMs?: number
  toolDurationMs?: number
  classifierDurationMs?: number
  toolCount?: number
  hookCount?: number
  classifierCount?: number
  configWriteCount?: number
}
export type SystemAwaySummaryMessage = SystemMessageBase & { subtype: 'away_summary'; content: string }
export type SystemBridgeStatusMessage = SystemMessageBase & { subtype: 'bridge_status'; content: string; url: string; upgradeNudge?: string }
export type SystemInformationalMessage = SystemMessageBase & { subtype: 'informational'; content: string; preventContinuation?: boolean; workflowInteraction?: { kind: string; event: string; key: string } }
export type SystemMemorySavedMessage = SystemMessageBase & { subtype: 'memory_saved'; writtenPaths: string[]; verb?: string; teamCount?: number }
export type SystemMessageLevel = string
export type SystemMicrocompactBoundaryMessage = SystemMessageBase & {
  subtype: 'microcompact_boundary'
  content: string
  microcompactMetadata: {
    trigger: 'auto'
    preTokens: number
    tokensSaved: number
    compactedToolIds: string[]
    clearedAttachmentUUIDs: string[]
  }
}
export type SystemPermissionRetryMessage = SystemMessageBase & { subtype: 'permission_retry'; content: string; commands: string[] }
export type SystemScheduledTaskFireMessage = SystemMessageBase & { subtype: 'scheduled_task_fire'; content: string }
export type SystemTurnDurationMessage = SystemMessageBase & {
  subtype: 'turn_duration'
  durationMs: number
  budgetTokens?: number
  budgetLimit?: number
  budgetNudges?: number
  messageCount?: number
}
export type SystemThinkingMessage = SystemMessageBase & { subtype: 'thinking'; content: string }

export type SystemStopHookSummaryMessage = SystemMessageBase & {
  subtype: 'stop_hook_summary'
  hookLabel: string
  hookCount: number
  totalDurationMs?: number
  hookInfos: StopHookInfo[]
  hookErrors: string[]
  preventedContinuation: boolean
  stopReason?: string
  hasOutput: boolean
}

export type GroupedToolUseMessage = MessageBase & {
  type: 'grouped_tool_use'
  toolName: string
  messages: NormalizedAssistantMessage<ToolUseBlockParam>[]
  results: NormalizedUserMessage[]
  displayMessage: NormalizedAssistantMessage | NormalizedUserMessage
}

export type CollapsibleMessage = AssistantMessage | NormalizedUserMessage | GroupedToolUseMessage
export type HookResultMessage = AttachmentMessage | ProgressMessage<HookProgress>


export type CollapsedReadSearchGroup = {
  type: 'collapsed_read_search'
  thinkingDurationMs?: number
  uuid: UUID
  timestamp?: unknown
  searchCount: number
  readCount: number
  listCount: number
  replCount: number
  memorySearchCount: number
  memoryReadCount: number
  memoryWriteCount: number
  readFilePaths: string[]
  searchArgs: string[]
  latestDisplayHint?: string
  messages: CollapsibleMessage[]
  displayMessage: CollapsibleMessage
  mcpCallCount?: number
  mcpServerNames?: string[]
  bashCount?: number
  gitOpBashCount?: number
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  hookTotalMs?: number
  hookCount?: number
  hookInfos?: StopHookInfo[]
  relevantMemories?: { path: string; content: string; mtimeMs: number }[]
  teamMemorySearchCount?: number
  teamMemoryReadCount?: number
  teamMemoryWriteCount?: number
  [key: string]: unknown
}

export type RenderableMessage = Exclude<NormalizedMessage, ProgressMessage>
