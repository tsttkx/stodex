import type { MessageBundle } from "../state"
import { workflowContextTokens } from "./usage"

const cache = new WeakMap<
  MessageBundle[],
  {
    tokenCount: number | undefined
    toolCount: number
    model?: string
    updatedAt: number
    toolTimings: Array<{ start: number; end?: number }>
  }
>()

/** Message arrays are immutable projections; inactive agents need no repeated transcript scan. */
export function workflowHistorySummary(history: MessageBundle[]) {
  const known = cache.get(history)
  if (known) return known
  const result = {
    tokenCount: workflowContextTokens(history),
    toolCount: 0,
    model: undefined as string | undefined,
    updatedAt: 0,
    toolTimings: [] as Array<{ start: number; end?: number }>,
  }
  for (const message of history) {
    result.updatedAt = Math.max(result.updatedAt, message.info.time.created)
    if (message.info.role === "assistant") {
      result.model = message.info.modelID
      result.updatedAt = Math.max(result.updatedAt, message.info.time.completed ?? 0)
    }
    for (const part of message.parts) {
      if (part.type !== "tool") continue
      if (part.tool !== "todowrite") result.toolCount++
      if (!("time" in part.state)) continue
      result.toolTimings.push({
        start: part.state.time.start,
        ...("end" in part.state.time ? { end: part.state.time.end } : {}),
      })
      result.updatedAt = Math.max(
        result.updatedAt,
        part.state.time.start,
        "end" in part.state.time ? (part.state.time.end ?? 0) : 0,
      )
    }
  }
  cache.set(history, result)
  return result
}
