import { useEffect, useState } from "react"
import { useAppActions, useAppState } from "../state"
import type { MessageBundle } from "../state"

export function agentProgressTokens(messages: MessageBundle[]) {
  const assistants = messages.flatMap((message) =>
    message.info.role === "assistant" && hasUsage(message.info) ? [message.info] : [],
  )
  const latest = assistants.at(-1)
  return (
    (latest ? latest.tokens.input + latest.tokens.cache.read + latest.tokens.cache.write : 0) +
    assistants.reduce((total, message) => total + message.tokens.output + message.tokens.reasoning, 0)
  )
}

// Completed agents report the final API response's context snapshot.
export function workflowContextTokens(messages: MessageBundle[]) {
  const latest = messages.findLast((message) => message.info.role === "assistant" && hasUsage(message.info))?.info
  if (latest?.role !== "assistant") return undefined
  return latest.tokens.input + latest.tokens.output + latest.tokens.reasoning + latest.tokens.cache.read + latest.tokens.cache.write
}

function hasUsage(message: Extract<MessageBundle["info"], { role: "assistant" }>) {
  const known = "usageKnown" in message ? message.usageKnown : undefined
  if (known === true) return true
  if (known === false) return false
  return message.tokens.input + message.tokens.output + message.tokens.reasoning +
    message.tokens.cache.read + message.tokens.cache.write > 0
}

export function useWorkflowUsage(agents: { sessionId?: string; status?: string; tokenCount?: number; toolCount?: number }[]) {
  const actions = useAppActions()
  const sessions = useAppState((state) => state.sessions)
  const [usage, setUsage] = useState<{
    key: string
    values: Record<string, { tokenCount: number; toolCount: number; usageKnown?: boolean }>
  }>({ key: "", values: {} })
  const times = new Map(sessions.map((session) => [session.id, session.time.updated]))
  const key = JSON.stringify(agents.flatMap((agent) => agent.sessionId
    ? [[agent.sessionId, times.get(agent.sessionId), agent.status, agent.tokenCount]] : []))
  useEffect(() => {
    let cancelled = false
    const entries = JSON.parse(key) as [string, number | undefined, string | undefined, number | undefined][]
    const targets = [...new Set(entries.map(([id]) => id))]
    const active = [...new Set(entries.filter((entry) => entry[2] === "running").map(([id]) => id))]
    // V2 streaming does not necessarily update session.time.updated. Refresh only
    // active children, without fetching transcripts or overlapping slow requests.
    let timer: ReturnType<typeof setTimeout>
    const refresh = async (targets: string[]) => {
      for (let offset = 0; offset < targets.length && !cancelled; offset += 100) {
        const result = await actions.getSessionUsage(targets.slice(offset, offset + 100)).catch(() => undefined)
        if (result && !cancelled) setUsage((previous) => ({
          key,
          values: { ...(previous.key === key ? previous.values : {}), ...result },
        }))
      }
      if (!cancelled && active.length) timer = setTimeout(() => void refresh(active), 2000)
    }
    timer = setTimeout(() => void refresh(targets), 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [actions, key])
  return usage.key === key ? usage.values : {}
}
