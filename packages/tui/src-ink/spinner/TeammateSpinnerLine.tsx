import { Box, stringWidth, Text, useTerminalSize } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import { formatNumber, truncateToWidth } from "../../src-claude/utils/format"
import type { LocalAgentTask } from "../tasks/types"
import { useElapsedTime } from "../useElapsedTime"

const TEAMMATE_SELECT_HINT = "shift + ↑/↓ to select"

export function TeammateSpinnerLine({
  teammate,
  isLast,
  isSelected,
  isForegrounded,
}: {
  teammate: LocalAgentTask
  isLast: boolean
  isSelected?: boolean
  isForegrounded?: boolean
}) {
  const isHighlighted = isSelected || isForegrounded
  const treeChar = isHighlighted ? (isLast ? "╘═" : "╞═") : isLast ? "└─" : "├─"
  const { columns } = useTerminalSize()
  const elapsed = useElapsedTime(teammate.startTime, teammate.status === "running", 1_000, 0, teammate.endTime)
  const name = `@${teammate.name ?? "agent"}`
  const toolUseCount = teammate.toolUseCount
  const tokenCount = teammate.tokenCount ?? 0
  const statsText = ` · ${toolUseCount} tool ${toolUseCount === 1 ? "use" : "uses"} · ${formatNumber(tokenCount)} tokens`
  const selectHintText = ` · ${TEAMMATE_SELECT_HINT}`
  const viewHintText = " · enter to view"
  const basePrefix = 8
  const availableWithName = columns - basePrefix - stringWidth(name) - 2
  const showName = columns >= 60 && availableWithName >= 25
  const available = columns - basePrefix - (showName ? stringWidth(name) + 2 : 0)
  const showViewHint = Boolean(isSelected && !isForegrounded && available > stringWidth(viewHintText + statsText) + 30)
  const showSelectHint = Boolean(isHighlighted && available > stringWidth(selectHintText + statsText) + 30)
  const showStats = available > stringWidth(statsText) + 30
  const extras = (showStats ? stringWidth(statsText) : 0) +
    (showSelectHint ? stringWidth(selectHintText) : 0) +
    (showViewHint ? stringWidth(viewHintText) : 0)
  const recent = teammate.recentActivities?.at(-1)?.label
  const activity = truncateToWidth(recent ?? teammate.description, Math.max(25, available - extras - 1))

  return (
    <Box paddingLeft={3}>
      <Text color={isSelected ? "suggestion" : undefined} bold={isSelected}>{isSelected ? figures.pointer : " "}</Text>
      <Text dimColor={!isSelected}>{treeChar} </Text>
      {showName ? <Text color={isSelected ? "suggestion" : "cyan_FOR_SUBAGENTS_ONLY"}>{name}</Text> : null}
      {showName ? <Text dimColor={!isSelected}>: </Text> : null}
      {isHighlighted ? null : <Text dimColor>{activity.endsWith("…") ? activity : `${activity}…`}</Text>}
      {showStats ? <Text dimColor>{statsText}</Text> : null}
      {isHighlighted ? <Text dimColor> · {elapsed}</Text> : null}
      {showSelectHint ? <Text dimColor>{selectHintText}</Text> : null}
      {showViewHint ? <Text dimColor>{viewHintText}</Text> : null}
    </Box>
  )
}
