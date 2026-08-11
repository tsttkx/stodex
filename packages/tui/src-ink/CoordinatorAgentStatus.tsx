/**
 * CCB CoordinatorTaskPanel — steerable list of background agents.
 * Renders below the prompt input footer whenever Stodex background Agent sessions exist.
 */
import { Box, Text, stringWidth, useTerminalSize, wrapText } from "@anthropic/ink"
import figures from "figures"
import React, { useState } from "react"
import type { LocalAgentTask } from "./tasks/types"

const blackCircle = process.platform === "darwin" ? "⏺" : "●"
const playIcon = "▶"
const pauseIcon = "⏸"

export function CoordinatorTaskPanel({
  tasks,
  selectedIndex,
  viewingAgentTaskID,
  onViewMain,
  onViewAgent,
}: {
  tasks: LocalAgentTask[]
  selectedIndex?: number
  viewingAgentTaskID?: string
  onViewMain: () => void
  onViewAgent: (id: string) => void
}) {
  if (tasks.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={1}>
      <MainLine isSelected={selectedIndex === 0} isViewed={viewingAgentTaskID === undefined} onClick={onViewMain} />
      {tasks.map((task, index) => (
        <AgentLine
          key={task.id}
          task={task}
          isSelected={selectedIndex === index + 1}
          isViewed={viewingAgentTaskID === task.id}
          onClick={() => onViewAgent(task.id)}
        />
      ))}
    </Box>
  )
}

function MainLine({ isSelected, isViewed, onClick }: { isSelected: boolean; isViewed: boolean; onClick: () => void }) {
  const [hover, setHover] = useState(false)
  const prefix = isSelected || hover ? figures.pointer + " " : "  "
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <Text dimColor={!isSelected && !isViewed && !hover} bold={isViewed}>
        {prefix}{isViewed ? blackCircle : figures.circle} main
      </Text>
    </Box>
  )
}

function AgentLine({ task, isSelected, isViewed, onClick }: { task: LocalAgentTask; isSelected: boolean; isViewed: boolean; onClick: () => void }) {
  const { columns } = useTerminalSize()
  const [hover, setHover] = useState(false)
  const running = task.status === "running"
  const elapsed = formatDuration((running ? Date.now() : task.endTime ?? task.startTime) - task.startTime)
  const tokenText = task.tokenCount ? ` · ↓ ${formatNumber(task.tokenCount)} tokens` : ""
  const queuedText = task.queuedCount > 0 ? ` · ${task.queuedCount} queued` : ""
  const highlighted = isSelected || hover
  const prefix = highlighted ? figures.pointer + " " : "  "
  const bullet = isViewed ? blackCircle : figures.circle
  const separator = running ? playIcon : pauseIcon
  const name = task.name ? `${task.name}: ` : ""
  const hint = isSelected && !isViewed ? ` · x to ${running ? "stop" : "clear"}` : ""
  const suffix = ` ${separator} ${elapsed}${tokenText}${queuedText}${hint}`
  const available = columns - stringWidth(prefix) - stringWidth(`${bullet} `) - stringWidth(name) - stringWidth(suffix)
  const description = wrapText(task.description, Math.max(0, available), "truncate-end")
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <Text dimColor={!highlighted && !isViewed} bold={isViewed}>
        {prefix}{bullet}{" "}
        {task.name ? <><Text dimColor={false} bold>{task.name}</Text>{": "}</> : null}
        {description} {separator} {elapsed}{tokenText}
        {queuedText ? <Text color="warning">{queuedText}</Text> : null}
        {hint ? <Text dimColor>{hint}</Text> : null}
      </Text>
    </Box>
  )
}

function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function formatNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}
