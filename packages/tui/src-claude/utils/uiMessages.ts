import type { BetaContentBlock, BetaToolUseBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { HookAttachment } from '../types/attachment.js'
import { COMMAND_NAME_TAG, COMMAND_MESSAGE_TAG, COMMAND_ARGS_TAG } from '../constants/xml.js'
import type {
  ContentBlockParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import { randomUUID, type UUID } from 'crypto'
import { NO_CONTENT_MESSAGE } from '../constants/messages.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  NormalizedAssistantMessage,
  NormalizedMessage,
  NormalizedUserMessage,
  ProgressMessage,
  RenderableMessage,
  SystemCompactBoundaryMessage,
  SystemLocalCommandMessage,
  SystemMessage,
  UserMessage,
} from '../types/message.js'
import {
  extractTag,
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  stripPromptXMLTags,
} from '../stodex/message-text.js'

export {
  extractTag,
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  stripPromptXMLTags,
}

export const CANCEL_MESSAGE =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed."
export const REJECT_MESSAGE =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."
export const REJECT_MESSAGE_WITH_REASON_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n"
export const PLAN_REJECTION_PREFIX =
  'The agent proposed a plan that was rejected by the user. The user chose to stay in plan mode rather than proceed with implementation.\n\nRejected plan:\n'
export const NO_RESPONSE_REQUESTED = 'No response requested.'
export const SYNTHETIC_MODEL = '<synthetic>'
export const SYNTHETIC_MESSAGES = new Set([
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  CANCEL_MESSAGE,
  REJECT_MESSAGE,
  NO_RESPONSE_REQUESTED,
])

const AUTO_MODE_REJECTION_PREFIX =
  'Permission for this action has been denied. Reason: '

export function classifierDenialReason(content: string): string | undefined {
  if (!content.startsWith(AUTO_MODE_REJECTION_PREFIX)) return
  // Current and legacy hosts append recovery instructions addressed to the model.
  return content.slice(AUTO_MODE_REJECTION_PREFIX.length)
    .split(/ (?:Continue work that does not depend on this action\.|If you have other tasks that don't depend on this action, continue working on those\.)/, 1)[0]
    .trim()
    .replace(/([.!?。！？])\.$/, "$1")
}

export function isSyntheticMessage(message: Message): boolean {
  return (
    (message.type === 'assistant' || message.type === 'user') &&
    Array.isArray(message.message?.content) &&
    message.message.content[0]?.type === 'text' &&
    SYNTHETIC_MESSAGES.has(message.message.content[0].text)
  )
}

export function getLastAssistantMessage(
  messages: Message[],
): AssistantMessage | undefined {
  return messages.findLast(
    (message): message is AssistantMessage => message.type === 'assistant',
  )
}

export function createAssistantMessage({
  content,
  isVirtual,
}: {
  content: string | BetaContentBlock[]
  usage?: unknown
  isVirtual?: true
}): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id: randomUUID(),
      model: SYNTHETIC_MODEL,
      role: 'assistant',
      stop_reason: 'stop_sequence',
      stop_sequence: '',
      type: 'message',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      content:
        typeof content === 'string'
          ? [{ type: 'text', text: content === '' ? NO_CONTENT_MESSAGE : content }]
          : content,
    },
    isVirtual,
  } as AssistantMessage
}

export function createUserMessage({
  content,
  isMeta,
  isVisibleInTranscriptOnly,
  isVirtual,
  isCompactSummary,
  summarizeMetadata,
  toolUseResult,
  mcpMeta,
  uuid,
  timestamp,
  imagePasteIds,
  sourceToolAssistantUUID,
  permissionMode,
  origin,
}: {
  content: string | ContentBlockParam[]
  isMeta?: true
  isVisibleInTranscriptOnly?: true
  isVirtual?: true
  isCompactSummary?: true
  toolUseResult?: unknown
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  uuid?: UUID | string
  timestamp?: string
  imagePasteIds?: number[]
  sourceToolAssistantUUID?: UUID
  permissionMode?: string
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: string
  }
  origin?: unknown
}): UserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: content || NO_CONTENT_MESSAGE,
    },
    isMeta,
    isVisibleInTranscriptOnly,
    isVirtual,
    isCompactSummary,
    summarizeMetadata,
    uuid: (uuid as UUID | undefined) || randomUUID(),
    timestamp: timestamp ?? new Date().toISOString(),
    toolUseResult,
    mcpMeta,
    imagePasteIds,
    sourceToolAssistantUUID,
    permissionMode,
    origin,
  } as UserMessage
}

export function isNotEmptyMessage(message: Message): boolean {
  if (
    message.type === 'progress' ||
    message.type === 'attachment' ||
    message.type === 'system'
  ) {
    return true
  }
  if (message.type !== 'assistant' && message.type !== 'user') return false
  if (typeof message.message?.content === 'string') {
    return message.message.content.trim().length > 0
  }
  if (!Array.isArray(message.message?.content) || message.message.content.length === 0) {
    return false
  }
  if (message.message.content.length > 1) return true
  const content = message.message.content[0]
  if (content?.type !== 'text') return true
  return (
    content.text.trim().length > 0 &&
    content.text !== NO_CONTENT_MESSAGE &&
    content.text !== INTERRUPT_MESSAGE_FOR_TOOL_USE
  )
}

export function deriveUUID(parentUUID: UUID, index: number): UUID {
  return `${parentUUID.slice(0, 24)}${index.toString(16).padStart(12, '0')}` as UUID
}

export function normalizeMessages(messages: AssistantMessage[]): NormalizedAssistantMessage[]
export function normalizeMessages(messages: Message[]): NormalizedMessage[]
export function normalizeMessages(messages: Message[]): NormalizedMessage[] {
  let isNewChain = false
  return messages.flatMap<NormalizedMessage>(message => {
    if (message.type === 'assistant') {
      const content = Array.isArray(message.message.content)
        ? message.message.content
        : [{ type: 'text' as const, text: message.message.content }]
      isNewChain = isNewChain || content.length > 1
      return content.map((block, index) => ({
        ...message,
        uuid: isNewChain ? deriveUUID(message.uuid, index) : message.uuid,
        message: { ...message.message, id: message.message.id || message.uuid, content: [block] },
      })) as NormalizedAssistantMessage[]
    }
    if (message.type !== 'user') return [message]
    const content = Array.isArray(message.message.content)
      ? message.message.content
      : [{ type: 'text' as const, text: message.message.content }]
    isNewChain = isNewChain || content.length > 1
    let imageIndex = 0
    return content.map((block, index) => {
      const imageId =
        block.type === 'image' ? message.imagePasteIds?.[imageIndex++] : undefined
      return {
        ...message,
        uuid: isNewChain ? deriveUUID(message.uuid, index) : message.uuid,
        message: { ...message.message, content: [block] },
        imagePasteIds: imageId === undefined ? undefined : [imageId],
      } as NormalizedUserMessage
    })
  })
}

type ToolUseRequestMessage = NormalizedAssistantMessage & {
  message: { content: [ToolUseBlockParam] }
}

export function isToolUseRequestMessage(
  message: Message,
): message is ToolUseRequestMessage {
  return (
    message.type === 'assistant' &&
    Array.isArray(message.message.content) &&
    message.message.content.some(content => content.type === 'tool_use')
  )
}

export function isToolUseResultMessage(
  message: Message,
): message is NormalizedUserMessage & {
  message: { content: [ToolResultBlockParam] }
} {
  return (
    message.type === 'user' &&
    ((Array.isArray(message.message.content) &&
      message.message.content[0]?.type === 'tool_result') ||
      Boolean(message.toolUseResult))
  )
}

function isHookAttachmentMessage(
  message: Message,
): message is AttachmentMessage<Exclude<HookAttachment, { type: 'hook_permission_decision' }>> {
  return (
    message.type === 'attachment' &&
    [
      'hook_blocking_error',
      'hook_cancelled',
      'hook_error_during_execution',
      'hook_non_blocking_error',
      'hook_success',
      'hook_system_message',
      'hook_additional_context',
      'hook_stopped_continuation',
    ].includes(message.attachment.type)
  )
}

export function reorderMessagesInUI(
  messages: RenderableMessage[],
  syntheticStreamingToolUseMessages: NormalizedAssistantMessage[],
) {
  const groups = new Map<
    string,
    {
      toolUse: ToolUseRequestMessage | null
      preHooks: AttachmentMessage[]
      toolResult: NormalizedUserMessage | null
      postHooks: AttachmentMessage[]
    }
  >()
  const group = (id: string) => {
    const existing = groups.get(id)
    if (existing) return existing
    const created = {
      toolUse: null,
      preHooks: [],
      toolResult: null,
      postHooks: [],
    }
    groups.set(id, created)
    return created
  }
  messages.forEach(message => {
    if (isToolUseRequestMessage(message)) {
      const id = message.message.content[0]?.id
      if (id) group(id).toolUse = message
      return
    }
    if (isHookAttachmentMessage(message)) {
      if (message.attachment.hookEvent === 'PreToolUse') {
        group(message.attachment.toolUseID).preHooks.push(message)
      }
      if (message.attachment.hookEvent === 'PostToolUse') {
        group(message.attachment.toolUseID).postHooks.push(message)
      }
      return
    }
    if (
      message.type === 'user' &&
      message.message.content[0]?.type === 'tool_result'
    ) {
      group(message.message.content[0].tool_use_id).toolResult = message
    }
  })
  const result: typeof messages = []
  const processed = new Set<string>()
  messages.forEach(message => {
    if (isToolUseRequestMessage(message)) {
      const id = message.message.content[0]?.id
      if (!id || processed.has(id)) return
      processed.add(id)
      const current = groups.get(id)
      if (!current?.toolUse) return
      result.push(current.toolUse, ...current.preHooks)
      if (current.toolResult) result.push(current.toolResult)
      result.push(...current.postHooks)
      return
    }
    if (
      isHookAttachmentMessage(message) &&
      (message.attachment.hookEvent === 'PreToolUse' ||
        message.attachment.hookEvent === 'PostToolUse')
    ) {
      return
    }
    if (
      message.type === 'user' &&
      message.message.content[0]?.type === 'tool_result'
    ) {
      return
    }
    if (message.type === 'system' && message.subtype === 'api_error') {
      const previous = result.at(-1)
      if (previous?.type === 'system' && previous.subtype === 'api_error') {
        result[result.length - 1] = message
        return
      }
    }
    result.push(message)
  })
  result.push(...syntheticStreamingToolUseMessages)
  const last = result.at(-1)
  return result.filter(
    message =>
      message.type !== 'system' ||
      message.subtype !== 'api_error' ||
      message === last,
  )
}

export type MessageLookups = {
  siblingToolUseIDs: Map<string, Set<string>>
  progressMessagesByToolUseID: Map<string, ProgressMessage[]>
  inProgressHookCounts: Map<string, Map<string, number>>
  resolvedHookCounts: Map<string, Map<string, number>>
  toolResultByToolUseID: Map<string, NormalizedMessage>
  toolUseByToolUseID: Map<string, ToolUseBlockParam>
  normalizedMessageCount: number
  resolvedToolUseIDs: Set<string>
  erroredToolUseIDs: Set<string>
}

export function buildMessageLookups(
  normalizedMessages: NormalizedMessage[],
  messages: Message[],
): MessageLookups {
  const toolUseIDsByMessageID = new Map<string, Set<string>>()
  const toolUseIDToMessageID = new Map<string, string>()
  const toolUseByToolUseID = new Map<string, ToolUseBlockParam>()
  messages.forEach(message => {
    if (message.type !== 'assistant' || !Array.isArray(message.message.content)) return
    const id = typeof message.message.id === 'string' ? message.message.id : message.uuid
    const ids = toolUseIDsByMessageID.get(id) ?? new Set<string>()
    toolUseIDsByMessageID.set(id, ids)
    message.message.content.forEach(content => {
      if (content.type !== 'tool_use') return
      ids.add(content.id)
      toolUseIDToMessageID.set(content.id, id)
      toolUseByToolUseID.set(content.id, content)
    })
  })
  const siblingToolUseIDs = new Map<string, Set<string>>()
  toolUseIDToMessageID.forEach((messageID, toolUseID) => {
    siblingToolUseIDs.set(toolUseID, toolUseIDsByMessageID.get(messageID)!)
  })
  const progressMessagesByToolUseID = new Map<string, ProgressMessage[]>()
  const inProgressHookCounts = new Map<string, Map<string, number>>()
  const resolvedHookNames = new Map<string, Map<string, Set<string>>>()
  const toolResultByToolUseID = new Map<string, NormalizedMessage>()
  const resolvedToolUseIDs = new Set<string>()
  const erroredToolUseIDs = new Set<string>()
  normalizedMessages.forEach(message => {
    if (message.type === 'progress') {
      const id = String(message.parentToolUseID ?? message.toolUseID ?? '')
      if (id) {
        const progress = progressMessagesByToolUseID.get(id) ?? []
        progress.push(message)
        progressMessagesByToolUseID.set(id, progress)
        if (
          typeof message.data === 'object' &&
          message.data !== null &&
          'type' in message.data &&
          message.data.type === 'hook_progress' &&
          'hookEvent' in message.data &&
          typeof message.data.hookEvent === 'string'
        ) {
          const event = message.data.hookEvent
          const counts = inProgressHookCounts.get(id) ?? new Map<string, number>()
          counts.set(event, (counts.get(event) ?? 0) + 1)
          inProgressHookCounts.set(id, counts)
        }
      }
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      message.message.content.forEach(content => {
        if (content.type !== 'tool_result') return
        toolResultByToolUseID.set(content.tool_use_id, message)
        resolvedToolUseIDs.add(content.tool_use_id)
        if (content.is_error) erroredToolUseIDs.add(content.tool_use_id)
      })
    }
    if (message.type === 'assistant' && Array.isArray(message.message.content)) {
      message.message.content.forEach(content => {
        if (!('tool_use_id' in content) || typeof content.tool_use_id !== 'string') return
        resolvedToolUseIDs.add(content.tool_use_id)
      })
    }
    if (!isHookAttachmentMessage(message)) return
    const event = message.attachment.hookEvent
    const name = message.attachment.hookName
    if (!name) return
    const events = resolvedHookNames.get(message.attachment.toolUseID) ?? new Map<string, Set<string>>()
    const names = events.get(event) ?? new Set<string>()
    names.add(name)
    events.set(event, names)
    resolvedHookNames.set(message.attachment.toolUseID, events)
  })
  const resolvedHookCounts = new Map<string, Map<string, number>>()
  resolvedHookNames.forEach((events, id) => {
    resolvedHookCounts.set(
      id,
      new Map([...events].map(([event, names]) => [event, names.size])),
    )
  })
  return {
    siblingToolUseIDs,
    progressMessagesByToolUseID,
    inProgressHookCounts,
    resolvedHookCounts,
    toolResultByToolUseID,
    toolUseByToolUseID,
    normalizedMessageCount: normalizedMessages.length,
    resolvedToolUseIDs,
    erroredToolUseIDs,
  }
}

export const EMPTY_LOOKUPS: MessageLookups = {
  siblingToolUseIDs: new Map(),
  progressMessagesByToolUseID: new Map(),
  inProgressHookCounts: new Map(),
  resolvedHookCounts: new Map(),
  toolResultByToolUseID: new Map(),
  toolUseByToolUseID: new Map(),
  normalizedMessageCount: 0,
  resolvedToolUseIDs: new Set(),
  erroredToolUseIDs: new Set(),
}

export const EMPTY_STRING_SET: ReadonlySet<string> = Object.freeze(
  new Set<string>(),
)

export function buildSubagentLookups(
  messages: { message: AssistantMessage | NormalizedUserMessage }[],
) {
  const toolUseByToolUseID = new Map<string, ToolUseBlockParam>()
  const resolvedToolUseIDs = new Set<string>()
  const toolResultByToolUseID = new Map<string, NormalizedUserMessage>()
  messages.forEach(({ message }) => {
    if (message.type === 'assistant') {
      message.message.content.forEach(content => {
        if (content.type === 'tool_use') toolUseByToolUseID.set(content.id, content)
      })
      return
    }
    message.message.content.forEach(content => {
      if (content.type !== 'tool_result') return
      resolvedToolUseIDs.add(content.tool_use_id)
      toolResultByToolUseID.set(content.tool_use_id, message)
    })
  })
  return {
    lookups: {
      ...EMPTY_LOOKUPS,
      toolUseByToolUseID,
      resolvedToolUseIDs,
      toolResultByToolUseID,
    },
    inProgressToolUseIDs: new Set(
      [...toolUseByToolUseID.keys()].filter(id => !resolvedToolUseIDs.has(id)),
    ),
  }
}

export function getToolUseID(message: NormalizedMessage): string | null {
  if (message.type === 'attachment') {
    return isHookAttachmentMessage(message) ? message.attachment.toolUseID : null
  }
  if (message.type === 'assistant') {
    const content = message.message.content[0]
    return content?.type === 'tool_use' ? content.id : null
  }
  if (message.type === 'user') {
    if (typeof message.sourceToolUseID === 'string') return message.sourceToolUseID
    const content = message.message.content[0]
    return content?.type === 'tool_result' ? content.tool_use_id : null
  }
  if (message.type === 'progress') {
    return typeof message.toolUseID === 'string' ? message.toolUseID : null
  }
  if (message.type === 'system' && message.subtype === 'informational') {
    return typeof message.toolUseID === 'string' ? message.toolUseID : null
  }
  return null
}

export function getSiblingToolUseIDsFromLookup(
  message: NormalizedMessage,
  lookups: MessageLookups,
): ReadonlySet<string> {
  const id = getToolUseID(message)
  return id ? (lookups.siblingToolUseIDs.get(id) ?? EMPTY_STRING_SET) : EMPTY_STRING_SET
}

export function getProgressMessagesFromLookup(
  message: NormalizedMessage,
  lookups: MessageLookups,
): ProgressMessage[] {
  const id = getToolUseID(message)
  return id ? (lookups.progressMessagesByToolUseID.get(id) ?? []) : []
}

export function hasUnresolvedHooksFromLookup(
  toolUseID: string,
  hookEvent: string,
  lookups: MessageLookups,
): boolean {
  return (
    (lookups.inProgressHookCounts.get(toolUseID)?.get(hookEvent) ?? 0) >
    (lookups.resolvedHookCounts.get(toolUseID)?.get(hookEvent) ?? 0)
  )
}

export function getToolUseIDs(messages: NormalizedMessage[]): Set<string> {
  return new Set(
    messages.flatMap(message => {
      if (message.type !== 'assistant') return []
      const content = message.message.content[0]
      return content?.type === 'tool_use' ? [content.id] : []
    }),
  )
}

export function isEmptyMessageText(text: string): boolean {
  return stripPromptXMLTags(text).trim() === '' || text.trim() === NO_CONTENT_MESSAGE
}

export function extractTextContent(
  blocks: readonly { readonly type: string }[],
  separator = '',
): string {
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join(separator)
}

export function getContentText(
  content: string | readonly { readonly type: string }[],
): string | null {
  if (typeof content === 'string') return content
  return extractTextContent(content, '\n').trim() || null
}

export function getUserMessageText(
  message: Message | NormalizedMessage,
): string | null {
  if (message.type !== 'user') return null
  return getContentText(message.message.content)
}

export function getMessagesAfterCompactBoundary<
  T extends Message | NormalizedMessage,
>(messages: T[], _options?: { includeSnipped: true }): T[] {
  // Display callers retain snipped messages, as in Claude's includeSnipped UI branch.
  const index = messages.findLastIndex(
    message => message.type === 'system' && message.subtype === 'compact_boundary',
  )
  return index === -1 ? messages : messages.slice(index)
}

export function isCompactBoundaryMessage(
  message: Message | NormalizedMessage,
): message is SystemCompactBoundaryMessage {
  return message.type === 'system' && message.subtype === 'compact_boundary'
}

export function shouldShowUserMessage(
  message: NormalizedMessage,
  isTranscriptMode: boolean,
): boolean {
  if (message.type !== 'user') return true
  if (message.isMeta) {
    return (message.origin as { kind?: string } | undefined)?.kind === 'channel'
  }
  return !message.isVisibleInTranscriptOnly || isTranscriptMode
}

export type StreamingToolUse = {
  index: number
  contentBlock: BetaToolUseBlock
  unparsedToolInput: string
}

export type StreamingThinking = {
  followingText?: string
  thinking: string
  isStreaming: boolean
  streamingEndedAt?: number
}

// Claude messages.ts: local command presentation, without the execution registry.
export function formatCommandInputTags(
  commandName: string,
  args: string,
): string {
  return `<${COMMAND_NAME_TAG}>/${commandName}</${COMMAND_NAME_TAG}>
            <${COMMAND_MESSAGE_TAG}>${commandName}</${COMMAND_MESSAGE_TAG}>
            <${COMMAND_ARGS_TAG}>${args}</${COMMAND_ARGS_TAG}>`
}

// Claude messages.ts: local command presentation, without the execution registry.
export function createCommandInputMessage(
  content: string,
): SystemLocalCommandMessage {
  return {
    type: 'system',
    subtype: 'local_command',
    content,
    level: 'info',
    timestamp: new Date().toISOString(),
    uuid: randomUUID(),
    isMeta: false,
  }
}
