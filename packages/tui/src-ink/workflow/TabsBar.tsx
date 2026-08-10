import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { DynamicWorkflowRun } from "../state"
import { truncateLabel } from "./AgentList"
import { capTabsForDisplay, tabLabel } from "./selectors"
import { RUN_STATUS_COLOR, STATUS_DOT } from "./status"

const TAB_LABEL_MAX = 18
const MAX_TABS = 6

export function TabsBar({ runs, activeRunId }: { runs: DynamicWorkflowRun[]; activeRunId: string | null }) {
  if (runs.length === 0) return <Text color="subtle">(no runs)</Text>
  const display = capTabsForDisplay(runs, MAX_TABS)
  return (
    <Box>
      {display.runs.map((run) => {
        const active = run.runId === activeRunId
        const value = truncateLabel(tabLabel(run.workflowName, run.runId), TAB_LABEL_MAX)
        return (
          <Box key={run.runId} flexDirection="column" marginRight={2}>
            <Box>
              <Text color={RUN_STATUS_COLOR[run.status]}>{STATUS_DOT[run.status]}</Text>
              <Text> </Text>
              <Text color={active ? "claude" : undefined} bold={active}>{value}</Text>
            </Box>
            <Text color={active ? "claude" : undefined}>{active ? "═".repeat(value.length + 2) : ""}</Text>
          </Box>
        )
      })}
      {display.overflow > 0 ? (
        <Box flexDirection="column" marginRight={2}>
          <Text color="subtle">+{display.overflow}</Text>
          <Text> </Text>
        </Box>
      ) : null}
    </Box>
  )
}
