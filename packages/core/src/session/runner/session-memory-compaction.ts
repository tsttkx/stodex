export * as SessionMemoryCompaction from "./session-memory-compaction"

import { Message } from "@opencode-ai/llm"
import { Token } from "../../util/token"

export const DEFAULT_CONFIG = {
  minTokens: 10_000,
  minTextBlockMessages: 5,
  maxTokens: 40_000,
}

export function prepare(input: {
  readonly messages: ReadonlyArray<Message>
  readonly lastSummarizedMessageID?: string
}) {
  const lastSummarizedIndex = input.lastSummarizedMessageID
    ? input.messages.findIndex((message) => message.id === input.lastSummarizedMessageID)
    : input.messages.length - 1
  if (input.lastSummarizedMessageID && lastSummarizedIndex === -1) return
  return input.messages
    .slice(calculateMessagesToKeepIndex(input.messages, lastSummarizedIndex))
    .filter((message) => !isCompactBoundary(message))
}

export function calculateMessagesToKeepIndex(
  messages: ReadonlyArray<Message>,
  lastSummarizedIndex: number,
) {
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
