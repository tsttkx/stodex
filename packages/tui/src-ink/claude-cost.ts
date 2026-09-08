import type { Session } from "@opencode-ai/sdk/v2"
import type { MessageBundle } from "./state"

export function totalClaudeCost(messages: readonly MessageBundle[]): number {
  return messages.reduce((total, message) => total + (message.info.role === "assistant" ? message.info.cost : 0), 0)
}

export function formatClaudeCost(value: number): string {
  return `$${value.toFixed(4)}`
}

export function formatClaudeSessionCost(messages: readonly MessageBundle[], session?: Session): string {
  const assistants = messages.filter((message) => message.info.role === "assistant")
  const models = new Map<string, {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost: number
  }>()
  assistants.forEach((message) => {
    if (message.info.role !== "assistant") return
    const name = message.info.modelID
    const current = models.get(name) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
    models.set(name, {
      input: current.input + message.info.tokens.input,
      output: current.output + message.info.tokens.output,
      cacheRead: current.cacheRead + message.info.tokens.cache.read,
      cacheWrite: current.cacheWrite + message.info.tokens.cache.write,
      cost: current.cost + message.info.cost,
    })
  })
  const modelUsage = models.size === 0
    ? "Usage:                 0 input, 0 output, 0 cache read, 0 cache write"
    : `Usage by model:${[...models.entries()].map(([name, usage]) =>
        `\n${`${name}:`.padStart(21)}  ${formatNumber(usage.input)} input, ${formatNumber(usage.output)} output, ${formatNumber(usage.cacheRead)} cache read, ${formatNumber(usage.cacheWrite)} cache write (${formatClaudeCost(usage.cost)})`,
      ).join("")}`
  const apiDuration = assistants.reduce((total, message) => {
    if (message.info.role !== "assistant") return total
    return total + Math.max(0, (message.info.time.completed ?? message.info.time.created) - message.info.time.created)
  }, 0)
  const additions = session?.summary?.additions ?? 0
  const deletions = session?.summary?.deletions ?? 0
  return `Total cost:            ${formatClaudeCost(totalClaudeCost(messages))}\n` +
    `Total duration (API):  ${formatDuration(apiDuration)}\n` +
    `Total duration (wall): ${formatDuration(session ? Math.max(0, session.time.updated - session.time.created) : 0)}\n` +
    `Total code changes:    ${additions} ${additions === 1 ? "line" : "lines"} added, ${deletions} ${deletions === 1 ? "line" : "lines"} removed\n` +
    modelUsage
}

function formatNumber(value: number) {
  return new Intl.NumberFormat("en-US").format(value)
}

function formatDuration(value: number) {
  const seconds = Math.max(0, Math.floor(value / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m ${seconds % 60}s`
}
