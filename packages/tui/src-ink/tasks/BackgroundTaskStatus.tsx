import { Box, KeyboardShortcutHint, Text, stringWidth, useTerminalSize } from "@anthropic/ink"
import figures from "figures"
import React, { useState } from "react"
import { calculateHorizontalScrollWindow } from "../claude/horizontalScroll"
import type { BackgroundTask, LocalAgentTask } from "./types"

export function BackgroundTaskStatus({
  tasks,
  selected,
  onOpenDialog,
}: {
  tasks: BackgroundTask[]
  selected: boolean
  onOpenDialog: (taskId?: string) => void
}) {
  const { columns } = useTerminalSize()
  const agents = tasks.filter((task): task is LocalAgentTask => task.type === "local_agent")
  const foregroundAgents = agents.filter((task) => !task.isBackgrounded)
  if (foregroundAgents.length > 0 && foregroundAgents.length === tasks.length) {
    const pills = [
      { name: "main", taskID: undefined, idle: foregroundAgents.every((task) => task.status !== "running") },
      ...foregroundAgents.map((task) => ({ name: task.name ?? "agent", taskID: task.id, idle: task.status !== "running" })),
    ]
    const ordered = selected ? pills : [pills[0]!, ...pills.slice(1).toSorted((left, right) => Number(left.idle) - Number(right.idle))]
    const widths = ordered.map((pill, index) => stringWidth(`@${pill.name}`) + (index > 0 ? 1 : 0))
    const window = calculateHorizontalScrollWindow(widths, Math.max(20, columns - 24), 2, selected ? 0 : 0)
    return (
      <>
        {window.showLeftArrow ? <Text dimColor>{figures.arrowLeft} </Text> : null}
        {ordered.slice(window.startIndex, window.endIndex).map((pill, index) => (
          <React.Fragment key={`${pill.name}-${pill.taskID ?? "main"}`}>
            {index > 0 ? <Text> </Text> : null}
            <AgentPill name={pill.name} selected={selected && index === 0} viewed={pill.taskID === undefined} idle={pill.idle} onClick={() => onOpenDialog(pill.taskID)} />
          </React.Fragment>
        ))}
        {window.showRightArrow ? <Text dimColor> {figures.arrowRight}</Text> : null}
        <Text dimColor> · <KeyboardShortcutHint shortcut="shift + ↓" action="expand" /></Text>
      </>
    )
  }
  if (tasks.length === 0) return null
  if (tasks.some(task => task.type === "local_workflow")) {
    const count = tasks.reduce((total, task) => total + (task.type === "local_workflow" ? task.agentCount : task.type === "local_agent" ? 1 : 0), 0)
    return <Box onClick={() => onOpenDialog()}><Text color={selected ? "permission" : "subtle"}>← {count} agent{count === 1 ? "" : "s"}</Text></Box>
  }
  return (
    <>
      <SummaryPill selected={selected} onClick={() => onOpenDialog()}>{pillLabel(tasks)}</SummaryPill>
    </>
  )
}

function AgentPill({ name, selected, viewed, idle, onClick }: { name: string; selected: boolean; viewed: boolean; idle: boolean; onClick: () => void }) {
  const [hover, setHover] = useState(false)
  const highlighted = selected || hover
  const label = highlighted
    ? <Text color="background" inverse bold={viewed}>@{name}</Text>
    : idle
      ? <Text dimColor bold={viewed}>@{name}</Text>
      : <Text bold={viewed}>@{name}</Text>
  return <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>{label}</Box>
}

function SummaryPill({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  const [hover, setHover] = useState(false)
  return <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}><Text color="background" inverse={selected || hover}>{children}</Text></Box>
}

export function pillLabel(tasks: BackgroundTask[]) {
  if (tasks.length === 0) return ""
  if (tasks.every((task) => task.type === "local_bash")) {
    return tasks.length === 1 ? "1 shell" : `${tasks.length} shells`
  }
  if (tasks.every((task) => task.type === "dream")) return "dreaming"
  if (tasks.every((task) => task.type === "local_workflow")) return tasks.length === 1 ? "1 background workflow" : `${tasks.length} background workflows`
  if (tasks.every((task) => task.type === "local_agent")) {
    const active = tasks.filter((task) => ["running", "paused", "permission"].includes(task.status)).length
    if (active > 0) return active === 1 ? "1 local agent" : `${active} local agents`
    return tasks.length === 1 ? "1 finished agent" : `${tasks.length} finished agents`
  }
  return `${tasks.length} background ${tasks.length === 1 ? "task" : "tasks"}`
}
