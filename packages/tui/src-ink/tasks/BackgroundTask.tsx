import { Text, wrapText } from "@anthropic/ink"
import React from "react"
import { truncate } from "../../src-claude/utils/truncate"
import type { BackgroundTask, TaskStatus } from "./types"

export function BackgroundTaskLine({ task, maxActivityWidth = 40 }: { task: BackgroundTask; maxActivityWidth?: number }) {
  if (task.type === "local_bash") {
    return <Text>{truncate(task.kind === "monitor" ? task.description : task.command, maxActivityWidth, true)} <TaskStatusText status={task.status} label={task.status === "completed" ? "done" : task.status === "failed" ? "error" : task.status === "killed" ? "stopped" : undefined} /></Text>
  }
  if (task.type === "local_agent") {
    return <Text>{wrapText(task.description, maxActivityWidth, "truncate-end")} <TaskStatusText status={task.status} label={task.status === "completed" ? "done" : undefined} />{task.model ? <Text dimColor> · {task.model}</Text> : null}</Text>
  }
  if (task.type === "dream") {
    const count = task.filesTouched.length
    const detail = task.phase === "updating" && count > 0
      ? `${count} ${count === 1 ? "file" : "files"}`
      : `${task.sessionsReviewing} ${task.sessionsReviewing === 1 ? "session" : "sessions"}`
    return (
      <Text>
        {task.description} <Text dimColor>· {task.phase} · {detail}</Text>{" "}
        <TaskStatusText status={task.status} label={task.status === "completed" ? "done" : undefined} />
      </Text>
    )
  }
  return (
    <Text>
      {wrapText(task.workflowName, maxActivityWidth, "truncate-end")}{" "}
      <TaskStatusText
        status={task.status}
        label={
          task.status === "running"
            ? `${task.agentCount} ${task.agentCount === 1 ? "agent" : "agents"}`
            : task.status === "paused"
              ? `Ⅱ paused · ${task.agentCount} ${task.agentCount === 1 ? "agent" : "agents"}`
              : task.status === "completed"
                ? "done"
                : undefined
        }
      />
    </Text>
  )
}

export function TaskStatusText({ status, label, suffix }: { status: TaskStatus; label?: string; suffix?: string }) {
  const color = status === "completed" ? "success" : status === "failed" ? "error" :
    status === "killed" || status === "permission" ? "warning" : undefined
  return <Text color={color} dimColor>({label ?? status}{suffix})</Text>
}
