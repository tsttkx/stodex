export * as AgentUsage from "./agent-usage"

import type { SessionMessage } from "./message"

export function isMeasured(message: SessionMessage.Message) {
  if (message.type !== "assistant") return false
  const tokens = message.tokens
  if (message.usageKnown === true) return true
  if (message.usageKnown === false || !tokens) return false
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write > 0
}

export function summarize(messages: Iterable<SessionMessage.Message>) {
  const assistants = [...messages].filter((message) => message.type === "assistant")
  const measured = assistants.filter(isMeasured)
  const latest = measured.at(-1)
  return {
    inputTokens: latest?.tokens?.input ?? 0,
    outputTokens: measured.reduce((total, message) => total + (message.tokens?.output ?? 0), 0),
    reasoningTokens: measured.reduce((total, message) => total + (message.tokens?.reasoning ?? 0), 0),
    cacheReadTokens: latest?.tokens?.cache.read ?? 0,
    cacheWriteTokens: latest?.tokens?.cache.write ?? 0,
    toolUses: assistants.reduce(
      (total, message) => total + message.content.filter((part) => part.type === "tool").length,
      0,
    ),
  }
}

export function total(usage: ReturnType<typeof summarize>) {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.reasoningTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens
  )
}

export function cost(messages: Iterable<SessionMessage.Message>) {
  return [...messages].reduce(
    (total, message) =>
      total + (message.type === "assistant" && message.costKnown !== false ? (message.cost ?? 0) : 0),
    0,
  )
}
