import { Text, wrapText } from "@anthropic/ink"
import React from "react"
import type { BackgroundTask, TaskStatus } from "./types"

export function BackgroundTaskLine({ task, maxActivityWidth = 40 }: { task: BackgroundTask; maxActivityWidth?: number }) {
  if (task.type === "local_agent") {
    return <Text>{wrapText(task.description, maxActivityWidth, "truncate-end")} <TaskStatusText status={task.status} label={task.status === "completed" ? "done" : undefined} /></Text>
  }
  return (
    <Text>
      {wrapText(task.workflowName, maxActivityWidth, "truncate-end")}{" "}
      <TaskStatusText
        status={task.status}
        label={task.status === "running" ? `${task.agentCount} ${task.agentCount === 1 ? "agent" : "agents"}` : task.status === "completed" ? "done" : undefined}
      />
    </Text>
  )
}

export function TaskStatusText({ status, label, suffix }: { status: TaskStatus; label?: string; suffix?: string }) {
  const color = status === "completed" ? "success" : status === "failed" ? "error" :
    status === "killed" || status === "permission" ? "warning" : undefined
  return <Text color={color} dimColor>({label ?? status}{suffix})</Text>
}
