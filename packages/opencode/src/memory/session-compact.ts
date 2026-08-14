import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Token } from "@/util/token"

export interface SessionMemoryCompactConfig {
  minTokens: number
  minTextBlockMessages: number
  maxTokens: number
}

export const DEFAULT_SM_COMPACT_CONFIG: SessionMemoryCompactConfig = {
  minTokens: 10_000,
  minTextBlockMessages: 5,
  maxTokens: 40_000,
}

let smCompactConfig: SessionMemoryCompactConfig = { ...DEFAULT_SM_COMPACT_CONFIG }

export const DEFAULT_CONFIG = DEFAULT_SM_COMPACT_CONFIG
export type Config = SessionMemoryCompactConfig

export function setSessionMemoryCompactConfig(config: Partial<SessionMemoryCompactConfig>): void {
  smCompactConfig = { ...smCompactConfig, ...config }
}

export function getSessionMemoryCompactConfig(): SessionMemoryCompactConfig {
  return { ...smCompactConfig }
}

export function resetSessionMemoryCompactConfig(): void {
  smCompactConfig = { ...DEFAULT_SM_COMPACT_CONFIG }
}

export function hasTextBlocks(message: SessionV1.WithParts) {
  return message.parts.some((part) => part.type === "text" && part.text.length > 0)
}

/**
 * CCB keeps tool_use/tool_result and same-message-id thinking blocks together
 * when compaction slices the transcript. Stodex stores those blocks in one
 * durable message, so the equivalent invariant is a message-boundary slice.
 */
export function adjustIndexToPreserveAPIInvariants(messages: SessionV1.WithParts[], startIndex: number) {
  if (startIndex <= 0 || startIndex >= messages.length) return startIndex
  // CCB stores streamed thinking/tool blocks as separate records. Stodex's
  // durable schema stores all parts for one assistant turn under one message,
  // so a message-boundary slice already preserves those API invariants.
  return startIndex
}

export function calculateMessagesToKeepIndex(
  messages: SessionV1.WithParts[],
  lastSummarizedIndex: number,
  config = smCompactConfig,
) {
  if (!messages.length) return 0

  let startIndex = lastSummarizedIndex >= 0 ? lastSummarizedIndex + 1 : messages.length
  let totalTokens = 0
  let textBlockMessageCount = 0

  for (let index = startIndex; index < messages.length; index++) {
    const message = messages[index]!
    totalTokens += Token.estimate(JSON.stringify([message]))
    if (hasTextBlocks(message)) textBlockMessageCount++
  }

  if (
    totalTokens >= config.maxTokens ||
    (totalTokens >= config.minTokens && textBlockMessageCount >= config.minTextBlockMessages)
  )
    return adjustIndexToPreserveAPIInvariants(messages, startIndex)

  const boundary = messages.findLastIndex((message) => message.parts.some((part) => part.type === "compaction"))
  const floor = boundary === -1 ? 0 : boundary + 1
  for (let index = startIndex - 1; index >= floor; index--) {
    const message = messages[index]!
    totalTokens += Token.estimate(JSON.stringify([message]))
    if (hasTextBlocks(message)) textBlockMessageCount++
    startIndex = index

    if (totalTokens >= config.maxTokens) break
    if (totalTokens >= config.minTokens && textBlockMessageCount >= config.minTextBlockMessages) break
  }

  // Stodex persists each assistant tool call and its result in one ToolPart,
  // and reasoning blocks share that same message. Message-boundary slicing
  // therefore preserves the CCB tool-pair and thinking-block invariants.
  return adjustIndexToPreserveAPIInvariants(messages, startIndex)
}

export function shouldUseSessionMemoryCompaction(): boolean {
  if (process.env.STODEX_ENABLE_SESSION_MEMORY_COMPACTION === "1") return true
  if (process.env.STODEX_DISABLE_SESSION_MEMORY_COMPACTION === "1") return false
  return true
}

export function summary(input: {
  content: string
  memoryPath: string
  wasTruncated: boolean
}) {
  const base = `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.

${format(input.content)}`
  const full = input.wasTruncated
    ? `${base}\n\nSome session memory sections were truncated for length. The full session memory can be viewed at: ${input.memoryPath}`
    : base
  return `${full}

Recent messages are preserved verbatim.
Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I'll continue" or similar. Pick up the last task as if the break never happened.`
}

function format(content: string) {
  const withoutAnalysis = content.replace(/<analysis>[\s\S]*?<\/analysis>/, "")
  const match = withoutAnalysis.match(/<summary>([\s\S]*?)<\/summary>/)
  const formatted = match
    ? withoutAnalysis.replace(/<summary>[\s\S]*?<\/summary>/, `Summary:\n${(match[1] ?? "").trim()}`)
    : withoutAnalysis
  return formatted.replace(/\n\n+/g, "\n\n").trim()
}

export * as SessionMemoryCompact from "./session-compact"
