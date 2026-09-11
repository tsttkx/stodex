import { useEffect, useState } from "react"
import { useAppActions, useAppState } from "../state"
import type { MessageBundle } from "../state"

// The CCB panel reports one context snapshot, not the sum of every API request.
// Stodex stores reasoning separately from visible output, so include it once.
export function workflowContextTokens(messages: MessageBundle[]) {
  const latest = messages.findLast((message) => message.info.role === "assistant" && (
    message.info.tokens.input + message.info.tokens.output + message.info.tokens.reasoning +
    message.info.tokens.cache.read + message.info.tokens.cache.write > 0
  ))?.info
  if (latest?.role !== "assistant") return undefined
  return latest.tokens.input + latest.tokens.output + latest.tokens.reasoning + latest.tokens.cache.read + latest.tokens.cache.write
}

export function useWorkflowUsage(agents: { sessionId?: string; status?: string; tokenCount?: number; toolCount?: number }[]) {
  const actions = useAppActions()
  const sessions = useAppState((state) => state.sessions)
  const [usage, setUsage] = useState<Record<string, { tokenCount: number; toolCount: number }>>({})
  const times = new Map(sessions.map((session) => [session.id, session.time.updated]))
  const key = JSON.stringify(agents.flatMap((agent) => agent.sessionId
    ? [[agent.sessionId, times.get(agent.sessionId), agent.status, agent.tokenCount, agent.toolCount]] : []))
  useEffect(() => {
    let cancelled = false
    const targets = [...new Set((JSON.parse(key) as [string, ...unknown[]][]).map(([id]) => id))]
    const timer = setTimeout(() => {
      void (async () => {
        for (let offset = 0; offset < targets.length && !cancelled; offset += 100) {
          const result = await actions.getSessionUsage(targets.slice(offset, offset + 100)).catch(() => undefined)
          if (result && !cancelled) setUsage((previous) => ({ ...previous, ...result }))
        }
      })()
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [actions, key])
  return usage
}
