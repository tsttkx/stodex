import { Schema } from "effect"
import { Goal } from "@stodex-ai/schema/goal"
import { createHash, type UUID } from 'node:crypto'
import type {
  ContentBlockParam,
  RedactedThinkingBlockParam,
  ThinkingBlockParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { Part } from '@stodex-ai/sdk/v2'
import { parsePatch } from 'diff'
import { redactedReasoningPart } from '../../src-ink/messages/reasoning-visibility.js'
import type { MessageBundle, SessionHookActivity } from '../../src-ink/state.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../types/message.js'
import type { Attachment } from '../types/attachment.js'
import { createUserMessage, REJECT_MESSAGE_WITH_REASON_PREFIX } from '../utils/uiMessages.js'
import { INTERRUPT_MESSAGE_FOR_TOOL_USE } from './message-text.js'
import { CompactionPrompt } from '@stodex-ai/core/session/compaction-prompt'
import { CompactionRecent } from '@stodex-ai/core/session/compaction-recent'
import { ERROR_MESSAGE_USER_ABORT } from './ui-boundary.js'
import { isInterruptedMessage } from '../../src-ink/messages/InterruptedByUser.js'
import { presentationToolName } from './presentation-tools.js'
import { normalizeWebSearchResult } from './web-search-result.js'
import type { OrdinaryAgentMessage } from '../components/messages/UserTeammateMessage.js'

export type ClaudeMessageAdapterResult = {
  messages: Message[]
  /** Tool names present in the durable projection, including custom/MCP tools. */
  toolNames: string[]
  inProgressToolUseIDs: Set<string>
  streamingToolUses: []
  streamingThinking: null
  messageIDByUUIDPrefix: Map<string, string>
  primaryUUIDByMessageID: Map<string, UUID>
}

type PartTool = Extract<Part, { type: 'tool' }>
type AdaptedBundle = {
  messages: Message[]
  primary?: Message
  toolNames: string[]
  inProgressToolUseIDs: string[]
}

const adaptedBundleCache = new WeakMap<MessageBundle, AdaptedBundle>()
const emptyHookActivities: SessionHookActivity[] = []
/** Stable identity so a cache miss does not hand `Messages` a fresh array. */
const emptyStreamingToolUses: [] = []
type TranscriptProjection = 'finalized' | 'live'
const adaptedMessageCache = new WeakMap<
  MessageBundle[],
  WeakMap<SessionHookActivity[], Partial<Record<TranscriptProjection, ClaudeMessageAdapterResult>>>
>()

/**
 * Converts Stodex's durable MessageBundle projection into Claude Code's
 * render-only message protocol. Provider, account, network, and execution
 * objects never cross this boundary.
 */
export function adaptMessageBundles(
  messages: MessageBundle[],
  hookActivities: SessionHookActivity[] = emptyHookActivities,
  projection: TranscriptProjection = 'finalized',
): ClaudeMessageAdapterResult {
  const previous = adaptedMessageCache.get(messages)?.get(hookActivities)
  const cached = previous?.[projection]
  if (cached) return cached
  const output: Message[] = []
  const inProgressToolUseIDs = new Set<string>()
  const messageIDByUUIDPrefix = new Map<string, string>()
  const primaryUUIDByMessageID = new Map<string, UUID>()
  const toolNames = new Set<string>()

  for (const bundle of messages) {
    const finalized = isFinalizedClaudeMessage(bundle)
    if (!finalized && projection === 'finalized') continue
    let adapted = adaptedBundleCache.get(bundle)
    if (!adapted) {
      if (finalized) adapted = adaptBundle(bundle)
      else {
        const end = liveTranscriptPrefixEnd(bundle)
        if (end < 0) continue
        adapted = adaptBundle({ ...bundle, parts: bundle.parts.slice(0, end + 1) })
      }
      adaptedBundleCache.set(bundle, adapted)
    }
    adapted.toolNames.forEach(name => toolNames.add(name))
    adapted.inProgressToolUseIDs.forEach(id => inProgressToolUseIDs.add(id))
    for (const message of adapted.messages) {
      output.push(message)
      registerMessage(message, bundle.info.id, messageIDByUUIDPrefix)
    }
    if (adapted.primary) primaryUUIDByMessageID.set(bundle.info.id, adapted.primary.uuid)
  }

  for (const activity of hookActivities) {
    if (!activity.toolUseID) continue
    output.push({
      type: 'progress',
      uuid: stableUUID(`hook-progress:${activity.hookID}`),
      timestamp: new Date(0).toISOString(),
      toolUseID: activity.toolUseID,
      parentToolUseID: activity.toolUseID,
      data: {
        type: 'hook_progress',
        hookEvent: activity.hookEvent,
        hookName: activity.hookName,
      },
    })
    if (!activity.resolved) continue
    output.push({
      type: 'attachment',
      uuid: stableUUID(`hook-success:${activity.hookID}`),
      timestamp: new Date(0).toISOString(),
      attachment: {
        type: 'hook_success',
        hookEvent: activity.hookEvent,
        hookName: activity.hookName,
        toolUseID: activity.toolUseID,
        content: '',
      },
    })
  }

  // Keep the latest state per real request. Distinct child requests must never
  // collapse merely because they name the same directory or ask the same question.
  const interactionRows = new Map<string, number>()
  const hiddenRows = new Set<number>()
  output.forEach((message, index) => {
    if (message.type !== 'system' || message.subtype !== 'informational' || !message.workflowInteraction) return
    const key = message.workflowInteraction.key
    const previous = interactionRows.get(key)
    if (previous !== undefined) hiddenRows.add(previous)
    interactionRows.set(key, index)
  })

  const result = {
    messages: hiddenRows.size ? output.filter((_, index) => !hiddenRows.has(index)) : output,
    toolNames: [...toolNames],
    inProgressToolUseIDs,
    streamingToolUses: emptyStreamingToolUses,
    streamingThinking: null,
    messageIDByUUIDPrefix,
    primaryUUIDByMessageID,
  } satisfies ClaudeMessageAdapterResult
  const cache = adaptedMessageCache.get(messages) ?? new WeakMap<SessionHookActivity[], Partial<Record<TranscriptProjection, ClaudeMessageAdapterResult>>>()
  adaptedMessageCache.set(messages, cache)
  cache.set(hookActivities, { ...previous, [projection]: result })
  return result
}

function isFinalizedClaudeMessage(bundle: MessageBundle): boolean {
  if (bundle.info.role !== 'assistant') return true
  if (bundle.info.time.completed !== undefined || bundle.info.error !== undefined) return true
  return bundle.parts.every(part => {
    if (part.type === 'compaction' || part.type === 'retry') return true
    if (part.type !== 'text') return false
    return Boolean(part.synthetic || part.metadata?.claudeType === 'synthetic' || part.metadata?.claudeType === 'system')
  })
}

// A finished reasoning block already has its final duration. Commit its row
// before streaming the following reply, just as we do for an identified tool.
export function liveTranscriptPrefixEnd(bundle: MessageBundle | undefined): number {
  if (!bundle || bundle.info.role !== 'assistant' || bundle.info.time.completed !== undefined ||
      bundle.info.error || bundle.info.summary || bundle.contextSummary !== undefined) return -1
  return bundle.parts.findLastIndex(part => part.type === 'tool' ||
    (part.type === 'reasoning' && part.time?.end !== undefined))
}

function adaptBundle(source: MessageBundle): AdaptedBundle {
  const attachments = adaptContextAttachments(source)
  const bundle = attachments.parts.size > 0
    ? { ...source, parts: source.parts.filter(part => !attachments.parts.has(part)) }
    : source
  if (bundle.info.role === 'user') {
    const messages = bundle.parts.length > 0 ? [adaptUserBundle(bundle)] : []
    return {
      messages: [...messages, ...attachments.messages],
      primary: messages[0] ?? attachments.messages[0],
      toolNames: [],
      inProgressToolUseIDs: [],
    }
  }
  if (bundle.info.role !== 'assistant') {
    return { messages: [], toolNames: [], inProgressToolUseIDs: [] }
  }
  const inProgressToolUseIDs = new Set<string>()
  const toolNames = new Set<string>()
  const completions = bundle.parts.flatMap(part => {
    if (part.type !== 'tool' || part.tool !== 'GoalTool' || part.state.status !== 'completed' || part.state.input.status !== 'complete') return []
    const goal = part.state.metadata?.goal
    if (!Schema.is(Goal.State)(goal) || goal.status !== 'complete') return []
    const tokens = bundle.info.role === 'assistant' ? bundle.info.tokens : undefined
    return [{ part, message: {
      type: 'system' as const,
      subtype: 'goal_completed' as const,
      uuid: stableUUID(`goal-completed:${bundle.info.id}:${part.id}`),
      timestamp: new Date(part.state.time.end).toISOString(),
      goalCompletion: {
        objective: goal.objective,
        reason: typeof part.state.input.reason === 'string' ? part.state.input.reason : '',
        elapsed: Goal.elapsed(goal),
        turns: goal.turnsExecuted,
        // The final provider turn settles its usage after GoalTool completes.
        tokens: goal.tokensUsed + (tokens ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write : 0),
      },
    } }]
  })
  const assistant = adaptAssistantBundle(completions.length ? { ...bundle, parts: bundle.parts.filter(part => !completions.some(item => item.part === part)) } : bundle, inProgressToolUseIDs, toolNames)
  const messages = splitAssistantMessage(assistant.message)
  const primary = messages[0] ?? attachments.messages[0] ?? assistant.progress[0] ?? completions[0]?.message
  return {
    messages: [...messages, ...assistant.results, ...assistant.progress, ...attachments.messages, ...completions.map(item => item.message)],
    primary,
    toolNames: [...toolNames],
    inProgressToolUseIDs: [...inProgressToolUseIDs],
  }
}

/** Map durable context metadata to Claude's native attachment UI. */
function adaptContextAttachments(bundle: MessageBundle) {
  const parts = new Set<Part>()
  const messages: Message[] = []
  const memories: Array<{ path: string; content: string; mtimeMs: number }> = []
  for (const part of bundle.parts) {
    if (part.type !== 'text' || !part.synthetic) continue
    if (part.metadata?.compactionAttachmentPart !== undefined || part.metadata?.compactionAttachment !== undefined) {
      // A restored file can span several model messages. Only its final
      // metadata carries the attachment; the wrappers are never UI prose.
      parts.add(part)
      const attachment = isRecord(part.metadata.compactionAttachment)
        ? adaptCompactionAttachment(part.metadata.compactionAttachment)
        : undefined
      if (attachment) messages.push({
        type: 'attachment',
        uuid: stableUUID(`compaction-attachment:${bundle.info.id}:${part.id}`),
        timestamp: new Date(bundle.info.time.created).toISOString(),
        attachment,
      })
      continue
    }
    const nested = part.metadata?.nestedMemory
    const memoryPath = part.metadata?.memoryRelevantPath
    if (typeof memoryPath === 'string' && memoryPath.length > 0) {
      parts.add(part)
      // Legacy recall text includes the model-only wrapper and a saved-age
      // header. Claude renders the filename separately in its detail view.
      const text = part.text.replace(/^\s*<system-reminder>\r?\n/, '').replace(/\r?\n<\/system-reminder>\s*$/, '')
      const marker = `${memoryPath}:`
      const start = text.indexOf(marker)
      memories.push({
        path: memoryPath,
        content: start < 0 ? text : text.slice(start + marker.length).trimStart(),
        mtimeMs: typeof part.metadata?.memoryMtimeMs === 'number' && Number.isFinite(part.metadata.memoryMtimeMs)
          ? part.metadata.memoryMtimeMs
          : 0,
      })
      continue
    }
    if (!isRecord(nested)) continue
    if (typeof nested.path !== 'string' || nested.path.length === 0) {
      if (Array.isArray(nested.processedTriggerIDs)) parts.add(part)
      continue
    }
    parts.add(part)
    messages.push({
      type: 'attachment',
      uuid: stableUUID(`nested-memory:${bundle.info.id}:${part.id}`),
      timestamp: new Date(bundle.info.time.created).toISOString(),
      attachment: {
        type: 'nested_memory',
        path: nested.path,
        displayPath: nested.path,
        content: { path: nested.path, type: 'Project', content: part.text },
      },
    })
  }
  if (memories.length > 0) {
    messages.push({
      type: 'attachment',
      uuid: stableUUID(`relevant-memories:${bundle.info.id}`),
      timestamp: new Date(bundle.info.time.created).toISOString(),
      attachment: {
        type: 'relevant_memories',
        memories,
      },
    })
  }
  return { parts, messages }
}

function adaptCompactionAttachment(attachment: Record<string, unknown>): Attachment | undefined {
  if ((attachment.type === 'file' || attachment.type === 'compact_file_reference') &&
    typeof attachment.filename === 'string' && attachment.filename.length > 0) {
    const result = isRecord(attachment.result) ? attachment.result : undefined
    const value = result?.type === 'json' && isRecord(result.value) ? result.value : undefined
    const content = typeof value?.content === 'string' && value.encoding !== 'base64'
      ? value.content
      : result?.type === 'text' && typeof result.value === 'string' && !result.value.trimStart().startsWith('<persisted-output>')
        ? result.value
        : undefined
    if (attachment.type === 'file' && content !== undefined) {
      const lines = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length
      return {
        type: 'file',
        filename: attachment.filename,
        displayPath: attachment.filename,
        content: { type: 'text', file: {
          filePath: attachment.filename, content, numLines: lines, startLine: 1, totalLines: lines,
        } },
      }
    }
    // Persisted output previews and binary payloads do not provide a text
    // line count. Keep CCB's file reference instead of presenting their JSON.
    return { type: 'compact_file_reference', filename: attachment.filename, displayPath: attachment.filename }
  }
  if (attachment.type === 'plan_file_reference' && typeof attachment.planFilePath === 'string' &&
    typeof attachment.planContent === 'string') {
    return { type: 'plan_file_reference', planFilePath: attachment.planFilePath, planContent: attachment.planContent }
  }
  if (attachment.type === 'invoked_skills' && Array.isArray(attachment.skills)) {
    const skills = attachment.skills.flatMap(skill => isRecord(skill) && typeof skill.name === 'string' &&
      typeof skill.path === 'string' && typeof skill.content === 'string'
      ? [{ name: skill.name, path: skill.path, content: skill.content }]
      : [])
    if (skills.length > 0) return { type: 'invoked_skills', skills }
  }
}

/**
 * CCB's grouping and read/search collapse operate on one tool_use per
 * assistant message. V2 bundles can contain explanatory text and several
 * tool parts in one assistant message, so split only the render projection at
 * this boundary while keeping the durable bundle unchanged.
 */
function splitAssistantMessage(message: AssistantMessage): AssistantMessage[] {
  if (message.message.content.length === 0) return []
  if (!message.message.content.some((content) => content.type === 'tool_use')) {
    return [message]
  }
  return message.message.content.map((content, index) => ({
    ...message,
    uuid: stableUUID(`${message.uuid}:content:${index}`),
    message: {
      ...message.message,
      id: stableUUID(`${message.message.id}:content:${index}`),
      content: [content],
    },
  }))
}

function adaptUserBundle(bundle: MessageBundle): UserMessage {
  const content: ContentBlockParam[] = bundle.parts.flatMap(part => {
    if (part.type === 'text') {
      const ordinary = ordinaryAgentMessage(part)
      return [{ type: 'text' as const,
        text: ordinary?.message ?? (part.text.startsWith('# /loop — schedule a recurring prompt\n') ? `/loop ${part.text.slice(part.text.lastIndexOf('\n## Input\n\n') + 11)}` : part.text),
        ...(ordinary ? { stodexAgentMessage: ordinary } : {}),
      }]
    }
    if (part.type === 'file') return fileContent(part)
    if (part.type === 'subtask') {
      return [{ type: 'text' as const, text: part.prompt || `${part.agent} · ${part.description}` }]
    }
    if (part.type === 'agent') {
      return part.source?.value
        ? [{ type: 'text' as const, text: part.source.value }]
        : []
    }
    return []
  })
  return {
    type: 'user',
    uuid: stableUUID(`user:${bundle.info.id}`),
    timestamp: new Date(bundle.info.time.created).toISOString(),
    isMeta: bundle.parts.length > 0 && bundle.parts.every(part => part.type === 'text' && (Boolean(part.synthetic) || part.text.startsWith('<goal-steering '))),
    message: {
      role: 'user',
      content: content.length > 0 ? content : [{ type: 'text', text: '' }],
    },
  }
}

function adaptAssistantBundle(
  bundle: MessageBundle,
  inProgressToolUseIDs: Set<string>,
  toolNames: Set<string>,
): {
  message: AssistantMessage
  results: Message[]
  progress: Message[]
} {
  const content: ContentBlockParam[] = []
  const results: Message[] = []
  const progress: Message[] = []
  const toolParts: PartTool[] = []
  // The compatibility API stores the summarizer's output as assistant text.
  // A completed part must not pass through the ordinary reply renderer.
  const summaryText: string[] | undefined = bundle.info.role === 'assistant' && bundle.info.summary ? [] : undefined

  for (const part of bundle.parts) {
    if (part.type === 'text') {
      if (summaryText) {
        if (!part.ignored) summaryText.push(part.text)
        continue
      }
      const interaction = part.metadata?.workflowInteraction
      if (part.synthetic && isRecord(interaction) && typeof interaction.kind === 'string' &&
        typeof interaction.event === 'string' && typeof interaction.requestID === 'string' &&
        typeof interaction.sourceSessionID === 'string') {
        progress.push({
          type: 'system', subtype: 'informational', level: 'info', content: part.text,
          uuid: stableUUID(`workflow:${bundle.info.id}:${part.id}`),
          timestamp: new Date(bundle.info.time.created).toISOString(),
          workflowInteraction: { kind: interaction.kind, event: interaction.event,
            key: JSON.stringify([interaction.executionID, interaction.sourceSessionID, interaction.kind, interaction.requestID]) },
        })
        continue
      }
      if (part.synthetic && isRecord(part.metadata?.compactionFailure) && part.text.trim()) {
        progress.push(systemMessage(bundle, part.id, 'informational', part.text,
          part.metadata.compactionFailure.interrupted === true ? 'info' : 'error'))
        continue
      }
      const task = parseTaskEnvelope(part.text)
      if (task) {
        const toolID = stableToolID(`task:${bundle.info.id}:${part.id}`)
        const output = task.error
          ? { stdout: '', stderr: task.body, interrupted: false }
          : { stdout: task.summary ? `${task.summary}\n${task.body}` : task.body, stderr: '', interrupted: false }
        toolNames.add('Bash')
        content.push({
          type: 'tool_use',
          id: toolID,
          name: 'Bash',
          input: { command: 'task' },
        } as ToolUseBlockParam)
        results.push({
          type: 'user',
          uuid: stableUUID(`task-result:${bundle.info.id}:${part.id}`),
          timestamp: new Date(bundle.info.time.created).toISOString(),
          toolUseResult: output,
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: toolID,
              content: task.error ? task.body : output.stdout,
              ...(task.error ? { is_error: true } : {}),
            }],
          },
        } satisfies UserMessage)
        continue
      }
      // Stodex records background memory writes as metadata on the synthetic
      // assistant notification. Claude's renderer intentionally keeps those
      // lifecycle updates out of both the prompt transcript and Ctrl+O view;
      // memory state remains durable in the backend, so only the UI projection
      // is suppressed at this boundary.
      if (
        part.text.trim() &&
        part.text.trim() !== '<internal-placeholder>' &&
        !part.ignored &&
        !isBackgroundMemoryNotification(part.metadata)
      ) {
        // Old DeepSeek responses may contain a textual call instead of a real
        // tool part. This projection reports that failure; it must never replay
        // history or manufacture a successful tool invocation.
        if (!part.synthetic && bundle.info.role === 'assistant' && bundle.info.time.completed &&
          /deepseek/i.test(`${bundle.info.providerID}/${bundle.info.modelID}`) &&
          !bundle.parts.some(candidate => candidate.type === 'tool') &&
          /^\s*<[|｜]{1,2}DSML[|｜]{1,2}\s*(calls|function_calls)>[\s\S]*<\/[|｜]{1,2}DSML[|｜]{1,2}\s*\1>\s*$/.test(part.text)) {
          const names = [...new Set([...part.text.matchAll(/<[|｜]{1,2}DSML[|｜]{1,2}\s*invoke name="([a-zA-Z0-9_.:-]+)">/g)]
            .map(match => match[1]))].slice(0, 8)
          progress.push(systemMessage(bundle, part.id, 'informational',
            `模型返回了未执行的工具调用${names.length ? `（${names.join('、')}）` : ''}。这条历史记录没有对应的执行结果，恢复会话不会执行它。`, 'warning'))
          continue
        }
        content.push({ type: 'text', text: part.text })
      }
      continue
    }
    if (part.type === 'reasoning') {
      if (redactedReasoningPart(part.metadata)) {
        content.push({ type: 'redacted_thinking', data: '' } as RedactedThinkingBlockParam)
      } else if (part.text) {
        const durationMs = part.time?.end !== undefined
          ? Math.max(0, part.time.end - part.time.start)
          : undefined
        content.push({
          type: 'thinking',
          thinking: part.text,
          ...(durationMs !== undefined ? { thinkingDurationMs: durationMs } : {}),
        } as ThinkingBlockParam)
      }
      continue
    }
    if (part.type === 'tool') {
      toolParts.push(part)
      const toolID = stableToolID(part.callID || part.id)
      const toolName = presentationToolNameForPart(part)
      toolNames.add(toolName)
      content.push({
        type: 'tool_use',
        id: toolID,
        name: toolName,
        input: adaptToolInput(
          toolName,
          part.state.status === 'pending' && part.state.raw ? parseInput(part.state.raw) : part.state.input,
          toolMetadata(part),
        ),
      } as ToolUseBlockParam)
      if (part.state.status === 'pending' || part.state.status === 'running') {
        inProgressToolUseIDs.add(toolID)
        progress.push(adaptProgressMessage(bundle, part, toolID))
      }
      continue
    }
    if (part.type === 'compaction') {
      progress.push({
        ...systemMessage(bundle, part.id, 'compact_boundary', 'Context compacted'),
        compactResult: { id: bundle.info.id, auto: part.auto !== false, summary: bundle.contextSummary
          ? CompactionPrompt.getCompactUserSummaryMessage({ summary: bundle.contextSummary,
            suppressFollowUpQuestions: part.auto !== false, transcriptPath: bundle.contextTranscriptPath,
            recentMessagesPreserved: CompactionRecent.hasConversationMessages(CompactionRecent.parse(bundle.contextRecent ?? '')),
          }) : '' },
      })
      continue
    }
    if (part.type === 'retry') {
      progress.push(systemMessage(bundle, part.id, 'informational', `Retrying request (attempt ${part.attempt})…`, 'warning'))
    }
  }

  const summary = summaryText?.join('\n\n')
  if (summary?.trim() && !(bundle.contextSummary && bundle.parts.some(part => part.type === 'compaction'))) {
    progress.push(createUserMessage({
      uuid: stableUUID(`compact-summary:${bundle.info.id}`),
      timestamp: new Date(bundle.info.time.created).toISOString(),
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      content: summary,
    }))
  }
  const error = assistantError(bundle)
  if (error) content.push({ type: 'text', text: error })

  const message: AssistantMessage = {
    type: 'assistant',
    uuid: stableUUID(`assistant:${bundle.info.id}`),
    timestamp: new Date(bundle.info.time.created).toISOString(),
    isApiErrorMessage: Boolean(error),
    isSynthetic: bundle.parts.length > 0 && bundle.parts.every(part =>
      part.type === 'text' && (part.synthetic || part.metadata?.memoryCommandOutput === true)),
    message: {
      role: 'assistant',
      id: stableUUID(`api:${bundle.info.id}`),
      model: bundle.info.role === 'assistant' ? bundle.info.modelID : 'stodex',
      content,
    },
  }

  for (const part of toolParts) {
    if (part.state.status !== 'completed' && part.state.status !== 'error') continue
    const toolID = stableToolID(part.callID || part.id)
    const failed = part.state.status === 'error'
    const resultOutput = part.state.status === 'error'
      ? isInterruptedTool(part)
        ? INTERRUPT_MESSAGE_FOR_TOOL_USE
        : part.state.metadata?.permissionDecision === 'rejected'
          ? REJECT_MESSAGE_WITH_REASON_PREFIX
          : part.state.error
      : part.state.output
    const resultText = failed && part.state.metadata?.permissionDecision !== 'rejected' &&
        presentationToolNameForPart(part) === 'Edit'
      ? `<tool_use_error>${resultOutput}</tool_use_error>`
      : resultOutput
    const block: ToolResultBlockParam = {
      type: 'tool_result',
      tool_use_id: toolID,
      content: resultText || (failed ? 'Tool failed' : '(No output)'),
      ...(failed ? { is_error: true } : {}),
    }
    results.push({
      type: 'user',
      uuid: stableUUID(`result:${bundle.info.id}:${part.id}`),
      timestamp: new Date(part.state.time.end).toISOString(),
      toolUseResult: normalizeToolResult(part, resultOutput),
      message: { role: 'user', content: [block] },
    } satisfies UserMessage)
  }

  return { message, results, progress }
}

/** Translate Stodex's model-facing tool arguments to Claude Code's UI schema. */
function adaptToolInput(
  toolName: string,
  value: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (toolName === 'Read') {
    const filePath = value.file_path ?? value.filePath ?? value.path
    return {
      ...value,
      ...(filePath !== undefined ? { file_path: filePath } : {}),
    }
  }
  if (toolName === 'Edit' || toolName === 'Write') {
    const firstFile = metadata && Array.isArray(metadata.files) && isRecord(metadata.files[0])
      ? metadata.files[0]
      : undefined
    const filePath = value.file_path ?? value.filePath ?? value.path ?? metadata?.filePath ??
      firstFile?.filePath ?? firstFile?.file
    return {
      ...value,
      ...(filePath !== undefined ? { file_path: filePath } : {}),
      ...(value.oldString !== undefined && value.old_string === undefined ? { old_string: value.oldString } : {}),
      ...(value.newString !== undefined && value.new_string === undefined ? { new_string: value.newString } : {}),
      ...(value.replaceAll !== undefined && value.replace_all === undefined ? { replace_all: value.replaceAll } : {}),
    }
  }
  if (toolName === 'AskUserQuestion' && Array.isArray(value.questions)) {
    return {
      ...value,
      questions: value.questions.map(question => {
        if (!isRecord(question)) return question
        return {
          ...question,
          multiSelect: question.multiSelect ?? question.multiple ?? false,
        }
      }),
    }
  }
  return value
}

function isBackgroundMemoryNotification(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  return Array.isArray(metadata.memorySavedPaths) || typeof metadata.memorySavedVerb === 'string'
}

function adaptProgressMessage(bundle: MessageBundle, part: PartTool, toolID: string): Message {
  const metadata = part.state.status === 'running' ? part.state.metadata : undefined
  return {
    type: 'progress',
    uuid: stableUUID(`progress:${bundle.info.id}:${part.id}`),
    timestamp: new Date(bundle.info.time.created).toISOString(),
    toolUseID: toolID,
    data: metadata?.type ? metadata : { type: 'tool_progress', ...metadata },
  }
}

function systemMessage(
  bundle: MessageBundle,
  partID: string,
  subtype: 'compact_boundary' | 'informational',
  content: string,
  level: 'info' | 'warning' | 'error' = 'info',
): Message {
  return {
    type: 'system',
    uuid: stableUUID(`system:${bundle.info.id}:${partID}:${subtype}`),
    timestamp: new Date(bundle.info.time.created).toISOString(),
    subtype,
    content,
    level,
  }
}

function fileContent(part: Extract<Part, { type: 'file' }>): ContentBlockParam[] {
  const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/s.exec(part.url)
  if (match) {
    return [{
      type: 'image',
      source: {
        type: 'base64',
        media_type: match[1] as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
        data: match[2] ?? '',
      },
    }]
  }
  return [{ type: 'text', text: `[attached file: ${part.filename ?? part.url}]` }]
}

function assistantError(bundle: MessageBundle): string | undefined {
  if (bundle.info.role !== 'assistant' || !bundle.info.error) return undefined
  const message = 'message' in bundle.info.error.data
    ? String(bundle.info.error.data.message)
    : bundle.info.error.name
  if (bundle.info.error.name === 'MessageAbortedError' || isInterruptedMessage(message)) {
    // Each cancelled tool already renders the interruption affordance below
    // its invocation. Preserve a standalone marker for text-only turns.
    return bundle.parts.some(part => part.type === 'tool' && isInterruptedTool(part))
      ? undefined
      : ERROR_MESSAGE_USER_ABORT
  }
  return message
}

function ordinaryAgentMessage(part: Extract<Part, { type: 'text' }>): OrdinaryAgentMessage | undefined {
  const origin = part.metadata?.origin
  if (part.metadata?.ordinaryTaskProgress !== true || !isRecord(origin) || origin.kind !== 'agent-message' ||
    typeof origin.sessionID !== 'string' || !origin.sessionID || typeof origin.taskID !== 'string' || !origin.taskID) return
  const envelope = part.text.trim().match(/^<agent-message>\s*([\s\S]*)\s*<\/agent-message>$/)
  if (!envelope?.[1]) return
  const parsed = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(envelope[1])
  if (parsed._tag === 'None' || !isRecord(parsed.value)) return
  const value = parsed.value
  if (!isRecord(value.from) || value.from.agentId !== origin.sessionID || value.from.taskID !== origin.taskID ||
    typeof value.from.name !== 'string' || !value.from.name.trim() ||
    typeof value.message !== 'string' || !value.message.trim() ||
    (value.summary !== undefined && typeof value.summary !== 'string')) return
  return { name: value.from.name, message: value.message, ...(typeof value.summary === 'string' ? { summary: value.summary } : {}) }
}

function isInterruptedTool(part: PartTool) {
  return part.state.status === 'error' &&
    (part.state.metadata?.interrupted === true || isInterruptedMessage(part.state.error))
}

function parseInput(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function parseTaskEnvelope(value: string): {
  id: string
  state: string
  summary?: string
  body: string
  error: boolean
} | undefined {
  const text = value.trim()
  const task = text.match(/^<task id="([^"]+)" state="([^"]+)">\r?\n([\s\S]*)\r?\n<\/task>$/)
  if (!task) return undefined
  const summary = task[3]?.match(/^<summary>([\s\S]*?)<\/summary>\r?\n/)
  const content = summary ? task[3]!.slice(summary[0].length) : task[3]!
  const result = content.match(/^<(task_result|task_error)>\r?\n?([\s\S]*?)\r?\n?<\/\1>$/)
  if (!result) return undefined
  return {
    id: task[1]!,
    state: task[2]!,
    summary: summary?.[1],
    body: result[2]!.trim(),
    error: result[1] === 'task_error',
  }
}

function normalizeToolResult(part: PartTool, output: string): unknown {
  const name = presentationToolNameForPart(part).toLowerCase()
  const metadata = toolMetadata(part)
  if (name === 'taskcreate' || name === 'taskupdate' || name === 'tasklist' || name === 'taskget') {
    return { output, subject: typeof part.state.input.subject === 'string' ? part.state.input.subject : undefined }
  }
  if (name === 'grep' || name === 'glob') {
    return {
      mode: 'content',
      numFiles: 0,
      filenames: [],
      content: output,
      numLines: output ? output.split('\n').length : 0,
    }
  }
  if (name === 'bash' || name === 'powershell') {
    const backgroundTaskId = stringValue(metadata?.backgroundTaskId ?? metadata?.task_id)
    return {
      stdout: stringValue(metadata?.stdout ?? metadata?.output) ?? (output === '(no output)' ? '' : output),
      stderr: stringValue(metadata?.stderr) ?? '',
      interrupted: metadata?.interrupted === true,
      ...(backgroundTaskId ? { backgroundTaskId } : {}),
      ...(typeof metadata?.isImage === 'boolean' ? { isImage: metadata.isImage } : {}),
      ...(stringValue(metadata?.persistedOutputPath)
        ? { persistedOutputPath: stringValue(metadata?.persistedOutputPath) }
        : {}),
      ...(typeof metadata?.persistedOutputSize === 'number'
        ? { persistedOutputSize: metadata.persistedOutputSize }
        : {}),
    }
  }
  if (name === 'read') return normalizeReadResult(part, metadata ?? {}, output)
  if (name === 'edit' && part.state.status === 'completed') return normalizeEditResult(part, metadata)
  if (name === 'write' && part.state.status === 'completed') return normalizeWriteResult(part, metadata, output)
  if (name === 'askuserquestion' && part.state.status === 'completed') return normalizeQuestionResult(part, metadata)
  if (name === 'websearch' && part.state.status === 'completed') return normalizeWebSearchResult(part, parseJson(output))
  if (name === 'webfetch' && part.state.status === 'completed') return normalizeWebFetchResult(part, metadata, output)
  if (metadata && Object.keys(metadata).length > 0) return metadata
  const parsed = parseJson(output)
  if (parsed !== output) return parsed
  return output
}

/** Claude's WebFetch output contract, including historical Stodex text results. */
function normalizeWebFetchResult(part: PartTool, metadata: Record<string, unknown> | undefined, output: string) {
  const parsed = parseJson(output)
  const data = typeof metadata?.result === 'string' || typeof metadata?.output === 'string'
    ? metadata
    : isRecord(parsed) ? parsed : metadata
  const result = stringValue(data?.result) ?? stringValue(data?.output) ?? output
  const elapsed = part.state.status === 'completed' ? part.state.time.end - part.state.time.start : undefined
  const duration = typeof data?.durationMs === 'number' ? data.durationMs : elapsed
  return {
    url: stringValue(data?.url) ?? stringValue(part.state.input.url) ?? '',
    // Older records retained the processed text but not the HTTP body size.
    bytes: typeof data?.bytes === 'number' && Number.isFinite(data.bytes) && data.bytes >= 0
      ? data.bytes
      : Buffer.byteLength(result, 'utf8'),
    code: typeof data?.code === 'number' && Number.isInteger(data.code) && data.code >= 100 && data.code <= 599
      ? data.code
      : undefined,
    codeText: stringValue(data?.codeText),
    result,
    durationMs: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : undefined,
  }
}

function presentationToolNameForPart(part: PartTool) {
  const name = presentationToolName(part.tool)
  if (name !== 'Bash') return name
  const metadata = toolMetadata(part)
  return metadata?.powershell === true || metadata?.type === 'powershell_progress' ? 'PowerShell' : name
}

function normalizeReadResult(part: PartTool, metadata: Record<string, unknown>, output: string) {
  if (isClaudeReadResult(metadata)) return metadata
  if (metadata.encoding === 'base64') {
    const base64 = stringValue(metadata.content)
    const mime = stringValue(metadata.mime)
    if (base64 && (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/gif' || mime === 'image/webp')) {
      return {
        type: 'image',
        file: { base64, type: mime, originalSize: Buffer.byteLength(base64, 'base64') },
      }
    }
  }
  const entries = Array.isArray(metadata.entries)
    ? metadata.entries.flatMap(entry => isRecord(entry) && typeof entry.path === 'string' ? [entry.path] : [])
    : undefined
  const content = entries?.join('\n') ?? stringValue(metadata.content) ?? output
  const numLines = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length
  const startLine = typeof metadata.offset === 'number'
    ? metadata.offset
    : typeof part.state.input.offset === 'number'
      ? part.state.input.offset
      : 1
  const filePath = stringValue(
    part.state.input.file_path ?? part.state.input.filePath ?? part.state.input.path ?? metadata.name ?? metadata.uri,
  ) ?? ''
  return {
    type: 'text',
    file: {
      filePath,
      content,
      numLines,
      startLine,
      totalLines: typeof metadata.next === 'number' ? metadata.next : Math.max(0, startLine + numLines - 1),
    },
  }
}

function normalizeEditResult(part: PartTool, metadata: Record<string, unknown> | undefined) {
  if (
    metadata &&
    typeof metadata.filePath === 'string' &&
    typeof metadata.oldString === 'string' &&
    typeof metadata.newString === 'string' &&
    typeof metadata.originalFile === 'string' &&
    Array.isArray(metadata.structuredPatch) &&
    typeof metadata.userModified === 'boolean' &&
    typeof metadata.replaceAll === 'boolean'
  ) return metadata
  const firstFile = metadata && Array.isArray(metadata.files) && isRecord(metadata.files[0])
    ? metadata.files[0]
    : undefined
  const patch = stringValue(firstFile?.patch)
  const hunks = patch
    ? parsePatch(patch).flatMap(file => file.hunks.map(hunk => ({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines: hunk.lines,
      })))
    : []
  return {
    filePath: stringValue(
      firstFile?.filePath ?? firstFile?.file ??
        part.state.input.file_path ?? part.state.input.filePath ?? part.state.input.path,
    ) ?? '',
    oldString: stringValue(part.state.input.old_string ?? part.state.input.oldString) ?? '',
    newString: stringValue(part.state.input.new_string ?? part.state.input.newString) ?? '',
    originalFile: hunks.flatMap(hunk => hunk.lines
      .filter(line => line.startsWith(' ') || line.startsWith('-'))
      .map(line => line.slice(1))).join('\n'),
    structuredPatch: hunks,
    userModified: false,
    replaceAll: part.state.input.replace_all === true || part.state.input.replaceAll === true,
  }
}

function normalizeWriteResult(
  part: PartTool,
  metadata: Record<string, unknown> | undefined,
  output: string,
) {
  if (
    metadata &&
    (metadata.type === 'create' || metadata.type === 'update') &&
    typeof metadata.filePath === 'string' &&
    typeof metadata.content === 'string' &&
    Array.isArray(metadata.structuredPatch) &&
    (typeof metadata.originalFile === 'string' || metadata.originalFile === null)
  ) return metadata
  const filePath = stringValue(
    metadata?.resource ?? metadata?.target ?? part.state.input.file_path ?? part.state.input.filePath ?? part.state.input.path,
  ) ?? ''
  const content = stringValue(part.state.input.content) ?? ''
  const update = metadata?.existed === true || output.toLowerCase().includes('updated')
  return {
    type: update ? 'update' : 'create',
    filePath,
    content,
    structuredPatch: [],
    originalFile: null,
  }
}

function normalizeQuestionResult(part: PartTool, metadata: Record<string, unknown> | undefined) {
  if (metadata && Array.isArray(metadata.questions) && isRecord(metadata.answers)) return metadata
  const questions = Array.isArray(part.state.input.questions)
    ? part.state.input.questions.flatMap<Record<string, unknown>>(question => {
        if (!isRecord(question)) return []
        return [{ ...question, multiSelect: question.multiSelect ?? question.multiple ?? false }]
      })
    : []
  const answerRows = metadata && Array.isArray(metadata.answers) ? metadata.answers : []
  return {
    questions,
    answers: Object.fromEntries(questions.map((question, index) => [
      stringValue(question.question) ?? '',
      Array.isArray(answerRows[index])
        ? answerRows[index].filter((answer): answer is string => typeof answer === 'string').join(', ')
        : '',
    ])),
    ...(metadata && isRecord(metadata.annotations) ? { annotations: metadata.annotations } : {}),
  }
}

function isClaudeReadResult(value: Record<string, unknown>) {
  return (
    (value.type === 'text' || value.type === 'image' || value.type === 'notebook' || value.type === 'pdf' ||
      value.type === 'parts' || value.type === 'file_unchanged') &&
    isRecord(value.file)
  )
}

function toolMetadata(part: PartTool): Record<string, unknown> | undefined {
  if (!('metadata' in part.state)) return undefined
  return part.state.metadata
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function parseJson(value: string): unknown {
  if (!value.trim()) return value
  try {
    return JSON.parse(value) as unknown
  } catch {
    return value
  }
}

function registerMessage(message: Message, messageID: string, map: Map<string, string>): void {
  map.set(stablePrefix(message.uuid), messageID)
}

function stableToolID(value: string): string {
  return value || stableUUID('tool:missing')
}

export function stablePrefix(value: string): string {
  return value.slice(0, 24)
}

export function stableUUID(value: string): UUID {
  const hex = createHash('sha1').update(value).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
