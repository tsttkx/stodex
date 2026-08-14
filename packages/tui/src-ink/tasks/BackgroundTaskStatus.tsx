import { Box, Text } from "@anthropic/ink"
import React, { useState } from "react"
import type { BackgroundTask } from "./types"

export function BackgroundTaskStatus({ tasks, selected, onOpenDialog }: { tasks: BackgroundTask[]; selected: boolean; onOpenDialog: () => void }) {
  if (tasks.length === 0) return null
  return (
    <SummaryPill selected={selected} onClick={onOpenDialog}>{pillLabel(tasks)}</SummaryPill>
  )
}

function SummaryPill({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  const [hover, setHover] = useState(false)
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <Text color="background" inverse={selected || hover}>{children}</Text>
    </Box>
  )
}

export function pillLabel(tasks: BackgroundTask[]) {
  const allDreams = tasks.every((task) => task.type === "dream")
  if (allDreams) return "dreaming"
  const allWorkflows = tasks.every((task) => task.type === "local_workflow")
  if (allWorkflows) return tasks.length === 1 ? "1 background workflow" : `${tasks.length} background workflows`
  const allAgents = tasks.every((task) => task.type === "local_agent")
  if (allAgents) return tasks.length === 1 ? "1 local agent" : `${tasks.length} local agents`
  return `${tasks.length} background ${tasks.length === 1 ? "task" : "tasks"}`
}
