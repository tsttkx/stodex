import { Box, Text } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import { formatNumber } from "../../src-claude/utils/format"
import type { LocalAgentTask } from "../tasks/types"
import { TeammateSpinnerLine } from "./TeammateSpinnerLine"

const TEAMMATE_SELECT_HINT = "shift + ↑/↓ to select"

export function TeammateSpinnerTree({
  tasks,
  selectedIndex,
  isInSelectionMode,
  viewingAgentTaskID,
  leaderVerb,
  leaderTokenCount,
  leaderIdleText,
}: {
  tasks: LocalAgentTask[]
  selectedIndex?: number
  isInSelectionMode?: boolean
  viewingAgentTaskID?: string
  leaderVerb?: string
  leaderTokenCount?: number
  leaderIdleText?: string
}) {
  const teammates = tasks
    .filter((task) => task.status === "running")
    .toSorted((left, right) =>
      (left.name ?? "agent").localeCompare(right.name ?? "agent") ||
      left.description.localeCompare(right.description) ||
      left.id.localeCompare(right.id))
  if (teammates.length === 0) return null
  const isLeaderForegrounded = viewingAgentTaskID === undefined
  const isLeaderSelected = isInSelectionMode === true && selectedIndex === -1
  const isLeaderHighlighted = isLeaderForegrounded || isLeaderSelected
  const isHideSelected = isInSelectionMode === true && selectedIndex === teammates.length

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box paddingLeft={3}>
        <Text color={isLeaderSelected ? "suggestion" : undefined} bold={isLeaderHighlighted}>
          {isLeaderSelected ? figures.pointer : " "}
        </Text>
        <Text dimColor={!isLeaderHighlighted} bold={isLeaderHighlighted}>{isLeaderHighlighted ? "╒═" : "┌─"} </Text>
        <Text bold={isLeaderHighlighted} color={isLeaderSelected ? "suggestion" : "cyan_FOR_SUBAGENTS_ONLY"}>team-lead</Text>
        {!isLeaderForegrounded && leaderVerb ? <Text dimColor>: {leaderVerb}…</Text> : null}
        {!isLeaderForegrounded && !leaderVerb && leaderIdleText ? <Text dimColor>: {leaderIdleText}</Text> : null}
        {leaderTokenCount !== undefined && leaderTokenCount > 0
          ? <Text dimColor={!isLeaderHighlighted}> · {formatNumber(leaderTokenCount)} tokens</Text>
          : null}
        {isLeaderHighlighted ? <Text dimColor> · {TEAMMATE_SELECT_HINT}</Text> : null}
        {isLeaderSelected && !isLeaderForegrounded ? <Text dimColor> · enter to view</Text> : null}
      </Box>
      {teammates.map((teammate, index) => (
        <TeammateSpinnerLine
          key={teammate.id}
          teammate={teammate}
          isLast={!isInSelectionMode && index === teammates.length - 1}
          isSelected={isInSelectionMode && selectedIndex === index}
          isForegrounded={viewingAgentTaskID === teammate.id}
        />
      ))}
      {isInSelectionMode ? <HideRow isSelected={isHideSelected} /> : null}
    </Box>
  )
}

function HideRow({ isSelected }: { isSelected: boolean }) {
  return (
    <Box paddingLeft={3}>
      <Text color={isSelected ? "suggestion" : undefined} bold={isSelected}>
        {isSelected ? figures.pointer : " "}
      </Text>
      <Text dimColor={!isSelected} bold={isSelected}>{isSelected ? "╘═" : "└─"} </Text>
      <Text dimColor={!isSelected} bold={isSelected}>hide</Text>
      {isSelected ? <Text dimColor> · enter to collapse</Text> : null}
    </Box>
  )
}
