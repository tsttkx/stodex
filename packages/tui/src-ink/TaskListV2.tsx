import { Box, Text, stringWidth, useTerminalSize } from "@anthropic/ink"
import type { Todo } from "@opencode-ai/sdk/v2"
import figures from "figures"
import React, { useEffect, useRef, useState } from "react"
import { truncateToWidth } from "./claude/truncate"

type Props = {
  tasks: Todo[]
  isStandalone?: boolean
}

const RECENT_COMPLETED_TTL_MS = 30_000

export function TaskListV2({ tasks, isStandalone = false }: Props) {
  const [, forceUpdate] = useState(0)
  const { rows, columns } = useTerminalSize()
  const completionTimestampsRef = useRef(new Map<string, number>())
  const previousCompletedIdsRef = useRef<Set<string> | null>(null)
  const normalized = tasks.map((task, index) => ({
    ...task,
    id: `${index + 1}`,
    subject: task.content,
    status: task.status === "completed" || task.status === "cancelled"
      ? "completed" as const
      : task.status === "in_progress"
        ? "in_progress" as const
        : "pending" as const,
  }))
  if (previousCompletedIdsRef.current === null) {
    previousCompletedIdsRef.current = new Set(
      normalized.filter((task) => task.status === "completed").map((task) => task.id),
    )
  }
  const maxDisplay = rows <= 10 ? 0 : Math.min(10, Math.max(3, rows - 14))
  const currentCompletedIds = new Set(
    normalized.filter((task) => task.status === "completed").map((task) => task.id),
  )
  const now = Date.now()
  for (const id of currentCompletedIds) {
    if (!previousCompletedIdsRef.current.has(id)) completionTimestampsRef.current.set(id, now)
  }
  for (const id of completionTimestampsRef.current.keys()) {
    if (!currentCompletedIds.has(id)) completionTimestampsRef.current.delete(id)
  }
  previousCompletedIdsRef.current = currentCompletedIds

  useEffect(() => {
    if (completionTimestampsRef.current.size === 0) return
    const currentNow = Date.now()
    const earliestExpiry = [...completionTimestampsRef.current.values()].reduce((earliest, timestamp) => {
      const expiry = timestamp + RECENT_COMPLETED_TTL_MS
      return expiry > currentNow && expiry < earliest ? expiry : earliest
    }, Infinity)
    if (earliestExpiry === Infinity) return
    const timer = setTimeout(() => forceUpdate((value) => value + 1), earliestExpiry - currentNow)
    return () => clearTimeout(timer)
  }, [tasks])

  if (tasks.length === 0) return null

  const completedCount = normalized.filter((task) => task.status === "completed").length
  const pendingCount = normalized.filter((task) => task.status === "pending").length
  const inProgressCount = normalized.length - completedCount - pendingCount
  const needsTruncation = normalized.length > maxDisplay
  const visibleTasks = needsTruncation
    ? [
        ...normalized
          .filter((task) => {
            const timestamp = completionTimestampsRef.current.get(task.id)
            return task.status === "completed" && timestamp && now - timestamp < RECENT_COMPLETED_TTL_MS
          })
          .sort(byIdAsc),
        ...normalized.filter((task) => task.status === "in_progress").sort(byIdAsc),
        ...normalized.filter((task) => task.status === "pending").sort(byIdAsc),
        ...normalized
          .filter((task) => {
            const timestamp = completionTimestampsRef.current.get(task.id)
            return task.status === "completed" && (!timestamp || now - timestamp >= RECENT_COMPLETED_TTL_MS)
          })
          .sort(byIdAsc),
      ].slice(0, maxDisplay)
    : normalized.toSorted(byIdAsc)
  const hiddenTasks = normalized.filter((task) => !visibleTasks.includes(task))
  const hiddenSummary = hiddenTasks.length > 0
    ? ` … +${[
        hiddenTasks.filter((task) => task.status === "in_progress").length > 0
          ? `${hiddenTasks.filter((task) => task.status === "in_progress").length} in progress`
          : "",
        hiddenTasks.filter((task) => task.status === "pending").length > 0
          ? `${hiddenTasks.filter((task) => task.status === "pending").length} pending`
          : "",
        hiddenTasks.filter((task) => task.status === "completed").length > 0
          ? `${hiddenTasks.filter((task) => task.status === "completed").length} completed`
          : "",
      ].filter(Boolean).join(", ")}`
    : ""
  const content = (
    <>
      {visibleTasks.map((task) => <TaskItem key={task.id} task={task} columns={columns} />)}
      {maxDisplay > 0 && hiddenSummary ? <Text dimColor>{hiddenSummary}</Text> : null}
    </>
  )
  if (isStandalone) {
    return (
      <Box flexDirection="column" marginTop={1} marginLeft={2}>
        <Box>
          <Text dimColor>
            <Text bold>{tasks.length}</Text>
            {" tasks ("}
            <Text bold>{completedCount}</Text>
            {" done, "}
            {inProgressCount > 0 ? <><Text bold>{inProgressCount}</Text>{" in progress, "}</> : null}
            <Text bold>{pendingCount}</Text>
            {" open)"}
          </Text>
        </Box>
        {content}
      </Box>
    )
  }
  return <Box flexDirection="column">{content}</Box>
}

type Task = {
  id: string
  subject: string
  status: "pending" | "in_progress" | "completed"
}

function TaskItem({ task, columns }: { task: Task; columns: number }) {
  const completed = task.status === "completed"
  const inProgress = task.status === "in_progress"
  const icon = completed ? figures.tick : inProgress ? figures.squareSmallFilled : figures.squareSmall
  const color = completed ? "success" as const : inProgress ? "claude" as const : undefined
  return (
    <Box>
      <Text color={color}>{icon} </Text>
      <Text bold={inProgress} strikethrough={completed} dimColor={completed}>
        {truncateToWidth(task.subject, Math.max(15, columns - 15))}
      </Text>
    </Box>
  )
}

function byIdAsc(left: Task, right: Task) {
  const leftNumber = Number.parseInt(left.id, 10)
  const rightNumber = Number.parseInt(right.id, 10)
  if (!Number.isNaN(leftNumber) && !Number.isNaN(rightNumber)) return leftNumber - rightNumber
  return left.id.localeCompare(right.id)
}
