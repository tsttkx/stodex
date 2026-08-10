import { Box, Text, useAnimationFrame } from "@anthropic/ink"
import React from "react"
import type { DynamicWorkflowAgent } from "../state"
import { ALL_PHASE } from "./selectors"
import type { MergedPhase } from "./selectors"
import { PHASE_COLOR, PHASE_MARK } from "./status"
import type { PhaseStatus } from "./status"

const SPINNER_FRAMES = ["·", "✢", "✱", "✶", "✻", "✽"]
const FRAME_MS = 120

type PhaseRow = {
  title: string
  status?: PhaseStatus
  done: number
  total: number
}

export function PhaseSidebar({
  phases,
  agents,
  selectedIndex,
  focused,
}: {
  phases: MergedPhase[]
  agents: DynamicWorkflowAgent[]
  selectedIndex: number
  focused: boolean
}) {
  const [ref, time] = useAnimationFrame(phases.some((phase) => phase.status === "running") ? FRAME_MS : null)
  const frame = SPINNER_FRAMES[Math.floor(time / FRAME_MS) % SPINNER_FRAMES.length]
  const rows: PhaseRow[] = [{
    title: ALL_PHASE,
    done: agents.filter((agent) => agent.status === "done").length,
    total: agents.length,
  }, ...phases]
  return (
    <Box ref={ref} flexDirection="column">
      {rows.map((row, index) => {
        const selected = index === selectedIndex
        const highlighted = selected && focused
        const mark = row.status === "running" ? frame : row.status ? PHASE_MARK[row.status] : " "
        return (
          <Box key={row.title} backgroundColor={highlighted ? "selectionBg" : undefined} justifyContent="space-between">
            <Box>
              <Text color={selected ? "claude" : undefined}>{highlighted ? ">" : " "}</Text>
              <Text> </Text>
              <Text color={row.status ? PHASE_COLOR[row.status] : "subtle"}>{mark}</Text>
              <Text> {row.title}</Text>
            </Box>
            <Text color="subtle">{row.done}/{row.total}</Text>
          </Box>
        )
      })}
    </Box>
  )
}
