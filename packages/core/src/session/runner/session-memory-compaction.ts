export * as SessionMemoryCompaction from "./session-memory-compaction"

import { Message } from "@stodex-ai/llm"
import { Token } from "../../util/token"
import { ToolOutputStore } from "../../tool-output-store"
import { CompactionToolOutput } from "../compaction-tool-output"

export const DEFAULT_CONFIG = {
  minTokens: 10_000,
  minTextBlockMessages: 5,
  maxTokens: 40_000,
}

export function prepare(input: {
  readonly messages: ReadonlyArray<Message>
  readonly lastSummarizedMessageID?: string
}) {
  if (!input.lastSummarizedMessageID) return
  // An assistant turn can project to several API messages with the same ID.
  const lastSummarizedIndex = input.messages.findLastIndex((message) => message.id === input.lastSummarizedMessageID)
  if (lastSummarizedIndex === -1) return
  // The extraction fork inherits budget replacements. A covered message ID
  // only proves its preview was seen, not the full result. Check the entire
  // history before selecting recent messages so an older preview cannot vanish.
  if (input.messages.some((message) => CompactionToolOutput.isReference(message) ||
    message.content.some((part) => part.type === "tool-result" && CompactionToolOutput.previews(part.result).length > 0))) return
  // Only the model can decide which facts in an unseen tool result are needed.
  // Fall back to summarization instead of either retaining the whole result or
  // clearing it before its contents have reached a summary.
  if (
    input.messages
      .slice(lastSummarizedIndex + 1)
      .some((message) => message.content.some((part) => part.type === "tool-result"))
  )
    return
  const covered = input.messages.map((message, index) => {
    if (index > lastSummarizedIndex || !message.content.some((part) => part.type === "tool-result")) return message
    return Message.make({
      ...message,
      content: message.content.map((part) =>
        part.type === "tool-result"
          ? { ...part, result: { type: "text" as const, value: ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE } }
          : part,
      ),
    })
  })
  const recent = covered
    .slice(calculateMessagesToKeepIndex(covered, lastSummarizedIndex))
    .filter((message) => !isCompactBoundary(message))
  // This is a cache eligibility bound, never a license to truncate unseen text.
  if (Token.estimate(JSON.stringify(recent)) > DEFAULT_CONFIG.maxTokens) return
  return recent
}

export function calculateMessagesToKeepIndex(messages: ReadonlyArray<Message>, lastSummarizedIndex: number) {
  if (messages.length === 0) return 0
  let startIndex = lastSummarizedIndex >= 0 ? lastSummarizedIndex + 1 : messages.length
  let totalTokens = messages
    .slice(startIndex)
    .reduce((total, message) => total + Token.estimate(JSON.stringify(message)), 0)
  let textBlockMessageCount = messages.slice(startIndex).filter(hasTextBlocks).length
  if (
    totalTokens >= DEFAULT_CONFIG.maxTokens ||
    (totalTokens >= DEFAULT_CONFIG.minTokens && textBlockMessageCount >= DEFAULT_CONFIG.minTextBlockMessages)
  )
    return adjustIndexToPreserveAPIInvariants(messages, startIndex)

  const boundary = messages.findLastIndex(isCompactBoundary)
  for (let index = startIndex - 1; index >= boundary + 1; index--) {
    const message = messages[index]!
    totalTokens += Token.estimate(JSON.stringify(message))
    if (hasTextBlocks(message)) textBlockMessageCount++
    startIndex = index
    if (
      totalTokens >= DEFAULT_CONFIG.maxTokens ||
      (totalTokens >= DEFAULT_CONFIG.minTokens && textBlockMessageCount >= DEFAULT_CONFIG.minTextBlockMessages)
    )
      break
  }
  return adjustIndexToPreserveAPIInvariants(messages, startIndex)
}

export function adjustIndexToPreserveAPIInvariants(messages: ReadonlyArray<Message>, startIndex: number) {
  if (startIndex <= 0 || startIndex >= messages.length) return startIndex
  let adjustedIndex = startIndex
  const allToolResultIDs = new Set(
    messages
      .slice(startIndex)
      .flatMap((message) => message.content.flatMap((part) => (part.type === "tool-result" ? [part.id] : []))),
  )
  const keptToolCallIDs = new Set(
    messages
      .slice(adjustedIndex)
      .flatMap((message) => message.content.flatMap((part) => (part.type === "tool-call" ? [part.id] : []))),
  )
  const neededToolCallIDs = new Set([...allToolResultIDs].filter((id) => !keptToolCallIDs.has(id)))
  for (let index = adjustedIndex - 1; index >= 0 && neededToolCallIDs.size > 0; index--) {
    const found = messages[index]!.content.flatMap((part) =>
      part.type === "tool-call" && neededToolCallIDs.has(part.id) ? [part.id] : [],
    )
    if (found.length === 0) continue
    adjustedIndex = index
    found.forEach((id) => neededToolCallIDs.delete(id))
  }

  const keptAssistantIDs = new Set(
    messages
      .slice(adjustedIndex)
      .flatMap((message) => (message.role === "assistant" && message.id ? [message.id] : [])),
  )
  for (let index = adjustedIndex - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === "assistant" && message.id && keptAssistantIDs.has(message.id)) adjustedIndex = index
  }
  return adjustedIndex
}

function hasTextBlocks(message: Message) {
  if (message.role !== "user" && message.role !== "assistant") return false
  return message.content.some((part) => part.type === "text" && part.text.length > 0)
}

function isCompactBoundary(message: Message) {
  const compaction = message.metadata?.["compaction"]
  return typeof compaction === "object" && compaction !== null
}
