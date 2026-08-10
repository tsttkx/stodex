import { Box, NoSelect, Text, useInput } from "@anthropic/ink"
import React, { useEffect, useMemo, useState } from "react"
import { useAppActions, useAppState } from "./state"
import type { MessageBundle } from "./state"

type ChildAgent = { id: string; role: string; created: number }
const emptyMessages: MessageBundle[] = []

export function SubagentStrip({ engaged, setEngaged }: { engaged: boolean; setEngaged: (value: boolean) => void }) {
  const actions = useAppActions()
  const sessionID = useAppState((state) => state.sessionID)
  const sessions = useAppState((state) => state.sessions)
  const status = useAppState((state) => state.status)
  const jobs = useAppState((state) => state.coordinator?.jobs)
  const [selected, setSelected] = useState(0)
  const [now, setNow] = useState(Date.now())
  const children = useMemo(() => {
    if (!sessionID) return []
    const rows = new Map<string, ChildAgent>()
    for (const session of sessions) {
      if (session.parentID !== sessionID) continue
      const sessionStatus = status[session.id]
      if (sessionStatus?.type !== "busy" && sessionStatus?.type !== "retry") continue
      rows.set(session.id, { id: session.id, role: roleFromTitle(session.title), created: session.time.created })
    }
    for (const job of jobs ?? []) {
      if (job.status !== "claimed" && job.status !== "running") continue
      if (job.id === sessionID) continue
      const existing = rows.get(job.id)
      if (existing) {
        existing.role = job.role
        continue
      }
      const session = sessions.find((item) => item.id === job.id)
      rows.set(job.id, {
        id: job.id,
        role: job.role,
        created: session?.time.created ?? (typeof job.startedAt === "number" ? job.startedAt : now),
      })
    }
    return [...rows.values()].toSorted((left, right) => left.created - right.created)
  }, [jobs, now, sessionID, sessions, status])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (children.length === 0) setEngaged(false)
    if (selected >= children.length) setSelected(Math.max(0, children.length - 1))
  }, [children.length, selected, setEngaged])
  useInput(
    (_input, key, event) => {
      if (key.upArrow) {
        event.stopImmediatePropagation()
        if (selected === 0) {
          setEngaged(false)
          return
        }
        setSelected((value) => value - 1)
        return
      }
      if (key.downArrow) {
        event.stopImmediatePropagation()
        setSelected((value) => Math.min(children.length - 1, value + 1))
        return
      }
      if (key.return) {
        event.stopImmediatePropagation()
        const item = children[selected]
        if (!item) return
        setEngaged(false)
        void actions.openSession(item.id)
      }
    },
    { isActive: engaged && children.length > 0 },
  )
  if (children.length === 0) return null
  return (
    <Box flexDirection="column" paddingTop={1} paddingX={2} flexShrink={0}>
      {children.map((child, index) => (
        <SubagentRow key={child.id} child={child} focused={engaged && selected === index} now={now} />
      ))}
    </Box>
  )
}

function SubagentRow({ child, focused, now }: { child: ChildAgent; focused: boolean; now: number }) {
  const messages = useAppState((state) => state.messages[child.id] ?? emptyMessages)
  return (
    <Box flexDirection="row">
      <NoSelect><Text color={focused ? "suggestion" : "success"}>
        {focused ? "> " : "  "}● 
      </Text></NoSelect>
      <Text color={focused ? "suggestion" : undefined}>
        {child.role}<Text dimColor> · {formatTokens(tokensFor(messages))} · {formatElapsed(now - child.created)}</Text>
      </Text>
    </Box>
  )
}

function roleFromTitle(title: string) {
  return title.match(/@(\w+) subagent/)?.[1] ?? "agent"
}

function tokensFor(messages: MessageBundle[]) {
  return messages.reduce((total, message) => total + (message.info.role === "assistant" ?
    message.info.tokens.total ?? message.info.tokens.input + message.info.tokens.output + message.info.tokens.reasoning : 0), 0)
}

function formatTokens(total: number) {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}m tok`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`
  return `${total} tok`
}

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}
