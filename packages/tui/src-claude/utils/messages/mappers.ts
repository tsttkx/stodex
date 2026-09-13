import { randomUUID, type UUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from 'src/constants/xml.js'
import type {
  SDKCompactBoundaryMessage,
  SDKMessage,
} from 'src/entrypoints/agentSdkTypes.js'
import type { ClaudeAILimits } from 'src/services/claudeAiLimits.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import type {
  AssistantMessage,
  CompactMetadata,
  ContentItem,
  Message,
} from 'src/types/message.js'
import stripAnsi from 'strip-ansi'
import { isRecord } from '../../../src-ink/public/util/record.js'
import { createAssistantMessage } from '../messages.js'
import { getPlan } from '../plans.js'

export function toInternalMessages(
  messages: readonly unknown[],
): Message[] {
  return messages.flatMap<Message>(message => {
    if (!isRecord(message)) return []
    if (message.type !== 'assistant' && message.type !== 'user' &&
      !(message.type === 'system' && message.subtype === 'compact_boundary')) return []
    const uuid = isUUID(message.uuid) ? message.uuid : randomUUID()
    const timestamp =
      typeof message.timestamp === 'string' && Number.isFinite(Date.parse(message.timestamp))
        ? message.timestamp
        : new Date().toISOString()
    switch (message.type) {
      case 'assistant':
      case 'user': {
        if (!isRecord(message.message)) return []
        const content = typeof message.message.content === 'string'
          ? message.message.content
          : Array.isArray(message.message.content)
            ? message.message.content.filter(isContentItem)
            : undefined
        if (content === undefined) return []
        if (Array.isArray(content) && content.length === 0 &&
          Array.isArray(message.message.content) && message.message.content.length !== 0) return []
        const payload = {
          ...message.message,
          id: typeof message.message.id === 'string' ? message.message.id : undefined,
          role: typeof message.message.role === 'string' ? message.message.role : undefined,
          usage: isRecord(message.message.usage) ? message.message.usage : undefined,
        }
        if (message.type === 'assistant') {
          return [{
            type: 'assistant',
            message: { ...payload, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content },
            uuid,
            timestamp,
            requestId: typeof message.requestId === 'string' ? message.requestId : undefined,
            error: message.error,
          }]
        }
        return [
          {
            type: 'user',
            message: { ...payload, content },
            uuid,
            timestamp,
            isMeta: message.isSynthetic === true,
          },
        ]
      }
      case 'system':
        // Handle compact boundary messages
        if (message.subtype === 'compact_boundary') {
          return [
            {
              type: 'system',
              content: 'Conversation compacted',
              level: 'info',
              subtype: 'compact_boundary',
              compactMetadata: fromSDKCompactMetadata(
                message.compact_metadata,
              ),
              uuid,
              timestamp,
            },
          ]
        }
        return []
      default:
        return []
    }
  })
}

function isUUID(value: unknown): value is UUID {
  return typeof value === 'string' && /^[^-]+(?:-[^-]+){4}$/.test(value)
}

export function isContentItem(block: unknown): block is ContentItem {
  if (!isRecord(block)) return false
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string'
    case 'connector_text':
      return typeof block.connector_text === 'string' &&
        (block.signature === undefined || typeof block.signature === 'string')
    case 'thinking':
      return typeof block.thinking === 'string' && typeof block.signature === 'string'
    case 'redacted_thinking':
      return typeof block.data === 'string'
    case 'tool_use':
      return typeof block.id === 'string' && typeof block.name === 'string' && 'input' in block
    case 'server_tool_use':
      return typeof block.id === 'string' &&
        (block.name === 'advisor'
          ? isRecord(block.input)
          : typeof block.name === 'string' && ['web_search', 'web_fetch', 'code_execution', 'bash_code_execution',
            'text_editor_code_execution', 'tool_search_tool_regex', 'tool_search_tool_bm25'].includes(block.name) && 'input' in block)
    case 'advisor_tool_result':
      if (typeof block.tool_use_id !== 'string' || !isRecord(block.content)) return false
      if (block.content.type === 'advisor_result') return typeof block.content.text === 'string'
      if (block.content.type === 'advisor_redacted_result') return typeof block.content.encrypted_content === 'string'
      return block.content.type === 'advisor_tool_result_error' && typeof block.content.error_code === 'string'
    case 'tool_result':
      return typeof block.tool_use_id === 'string' &&
        (block.is_error === undefined || typeof block.is_error === 'boolean') &&
        (block.content === undefined || typeof block.content === 'string' ||
          (Array.isArray(block.content) && block.content.every((item: unknown) =>
            isRecord(item) && (item.type === 'tool_reference'
              ? typeof item.tool_name === 'string'
              : typeof item.type === 'string' && ['text', 'image', 'document', 'search_result'].includes(item.type) && isContentItem(item)),
          )))
    case 'image':
    case 'document':
      if (!isRecord(block.source)) return false
      if (block.source.type === 'url') return typeof block.source.url === 'string'
      if (block.source.type === 'base64' || (block.type === 'document' && block.source.type === 'text')) {
        return typeof block.source.data === 'string' && typeof block.source.media_type === 'string'
      }
      return block.type === 'document' && block.source.type === 'content' &&
        (typeof block.source.content === 'string' ||
          (Array.isArray(block.source.content) && block.source.content.every((item: unknown) =>
            isRecord(item) && (item.type === 'text' || item.type === 'image') && isContentItem(item),
          )))
    case 'search_result':
      return typeof block.source === 'string' && typeof block.title === 'string' &&
        Array.isArray(block.content) && block.content.every((item: unknown) =>
          isRecord(item) && item.type === 'text' && typeof item.text === 'string',
        )
    case 'container_upload':
      return typeof block.file_id === 'string'
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
    case 'text_editor_code_execution_tool_result':
    case 'tool_search_tool_result':
      // These provider-owned blocks are retained for transcript fidelity. The
      // current message renderer does not render their result payloads.
      return typeof block.tool_use_id === 'string' &&
        (isRecord(block.content) || (Array.isArray(block.content) && block.content.every(isRecord)))
    default:
      return false
  }
}

type SDKCompactMetadata = SDKCompactBoundaryMessage['compact_metadata']

export function toSDKCompactMetadata(
  meta: CompactMetadata,
): SDKCompactMetadata {
  const seg = meta.preservedSegment
  return {
    trigger: meta.trigger,
    pre_tokens: meta.preTokens,
    ...(seg && {
      preserved_segment: {
        head_uuid: seg.headUuid,
        anchor_uuid: seg.anchorUuid,
        tail_uuid: seg.tailUuid,
      },
    }),
  }
}

/**
 * Shared SDK→internal compact_metadata converter.
 */
export function fromSDKCompactMetadata(
  meta: unknown,
): CompactMetadata {
  if (!isRecord(meta)) return {}
  const seg = meta.preserved_segment
  return {
    ...(meta.trigger === 'manual' || meta.trigger === 'auto' ? { trigger: meta.trigger } : {}),
    ...(typeof meta.pre_tokens === 'number' && Number.isFinite(meta.pre_tokens) && meta.pre_tokens >= 0
      ? { preTokens: meta.pre_tokens } : {}),
    ...(isRecord(seg) && isUUID(seg.head_uuid) && isUUID(seg.anchor_uuid) && isUUID(seg.tail_uuid) && {
      preservedSegment: {
        headUuid: seg.head_uuid,
        anchorUuid: seg.anchor_uuid,
        tailUuid: seg.tail_uuid,
      },
    }),
  }
}

export function toSDKMessages(messages: Message[]): SDKMessage[] {
  return messages.flatMap((message): SDKMessage[] => {
    switch (message.type) {
      case 'assistant':
        return [
          {
            type: 'assistant',
            message: normalizeAssistantMessageForSDK(message),
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: message.uuid,
            error: message.error,
          },
        ]
      case 'user':
        return [
          {
            type: 'user',
            message: message.message,
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: message.uuid,
            timestamp: message.timestamp,
            isSynthetic: message.isMeta || message.isVisibleInTranscriptOnly,
            // Structured tool output (not the string content sent to the
            // model — the full Output object). Rides the protobuf catchall
            // so web viewers can read things like BriefTool's file_uuid
            // without it polluting model context.
            ...(message.toolUseResult !== undefined
              ? { tool_use_result: message.toolUseResult }
              : {}),
          },
        ]
      case 'system':
        if (message.subtype === 'compact_boundary' && message.compactMetadata) {
          return [
            {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: message.uuid,
              compact_metadata: toSDKCompactMetadata(message.compactMetadata),
            },
          ]
        }
        // Only convert local_command messages that contain actual command
        // output (stdout/stderr). The same subtype is also used for command
        // input metadata (e.g. <command-name>...</command-name>) which must
        // not leak to the RC web UI.
        if (
          message.subtype === 'local_command' &&
          (message.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            message.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`))
        ) {
          return [
            localCommandOutputToSDKAssistantMessage(
              message.content,
              message.uuid,
            ),
          ]
        }
        return []
      default:
        return []
    }
  })
}

/**
 * Converts local command output (e.g. /voice, /cost) to a well-formed
 * SDKAssistantMessage so downstream consumers (mobile apps, session-ingress
 * v1alpha→v1beta converter) can parse it without schema changes.
 *
 * Emitted as assistant instead of the dedicated SDKLocalCommandOutputMessage
 * because the system/local_command_output subtype is unknown to:
 *   - mobile-apps Android SdkMessageTypes.kt (no local_command_output handler)
 *   - api-go session-ingress convertSystemEvent (only init/compact_boundary)
 * See: https://anthropic.sentry.io/issues/7266299248/ (Android)
 *
 * Strips ANSI (e.g. chalk.dim() in /cost) then unwraps the XML wrapper tags.
 */
export function localCommandOutputToSDKAssistantMessage(
  rawContent: string,
  uuid: UUID,
) {
  const cleanContent = stripAnsi(rawContent)
    .replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/, '$1')
    .replace(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/, '$1')
    .trim()
  // createAssistantMessage builds a complete APIAssistantMessage with id, type,
  // model: SYNTHETIC_MODEL, role, stop_reason, usage — all fields required by
  // downstream deserializers like Android's SdkAssistantMessage.
  const synthetic = createAssistantMessage({ content: cleanContent })
  return {
    type: 'assistant' as const,
    message: synthetic.message,
    parent_tool_use_id: null,
    session_id: getSessionId(),
    uuid,
  }
}

/**
 * Maps internal ClaudeAILimits to the SDK-facing SDKRateLimitInfo type,
 * stripping internal-only fields like unifiedRateLimitFallbackAvailable.
 */
export function toSDKRateLimitInfo(
  limits: ClaudeAILimits | undefined,
) {
  if (!limits) {
    return undefined
  }
  return {
    status: limits.status,
    ...(limits.resetsAt !== undefined && { resetsAt: limits.resetsAt }),
    ...(limits.rateLimitType !== undefined && {
      rateLimitType: limits.rateLimitType,
    }),
    ...(limits.utilization !== undefined && {
      utilization: limits.utilization,
    }),
    ...(limits.overageStatus !== undefined && {
      overageStatus: limits.overageStatus,
    }),
    ...(limits.overageResetsAt !== undefined && {
      overageResetsAt: limits.overageResetsAt,
    }),
    ...(limits.overageDisabledReason !== undefined && {
      overageDisabledReason: limits.overageDisabledReason,
    }),
    ...(limits.isUsingOverage !== undefined && {
      isUsingOverage: limits.isUsingOverage,
    }),
    ...(limits.surpassedThreshold !== undefined && {
      surpassedThreshold: limits.surpassedThreshold,
    }),
  }
}

/**
 * Normalizes tool inputs in assistant message content for SDK consumption.
 * Specifically injects plan content into ExitPlanModeV2 tool inputs since
 * the V2 tool reads plan from file instead of input, but SDK users expect
 * tool_input.plan to exist.
 */
function normalizeAssistantMessageForSDK(
  message: AssistantMessage,
): AssistantMessage['message'] {
  const content = message.message.content
  if (!Array.isArray(content)) {
    return message.message
  }

  const normalizedContent = content.map((block): ContentItem => {
    if (block.type !== 'tool_use') {
      return block
    }

    if (block.name === EXIT_PLAN_MODE_V2_TOOL_NAME) {
      const plan = getPlan()
      if (plan) {
        return {
          ...block,
          input: { ...(isRecord(block.input) ? block.input : {}), plan },
        }
      }
    }

    return block
  })

  return {
    ...message.message,
    content: normalizedContent,
  }
}
