import { Box, KeyboardShortcutHint, Text } from "@anthropic/ink"
import React from "react"
import { OffscreenFreeze } from "./claude/OffscreenFreeze"
import { useAppState } from "./state"
import type { LocalAgentTask } from "./tasks/types"

/** Claude Code's teammate transcript header, adapted to Stodex child sessions. */
export function TeammateViewHeader({ task }: { task: LocalAgentTask }) {
  const agent = useAppState((state) => state.agents.find((candidate) => candidate.name === task.name))
  const colors = {
    red: "red_FOR_SUBAGENTS_ONLY",
    blue: "blue_FOR_SUBAGENTS_ONLY",
    green: "green_FOR_SUBAGENTS_ONLY",
    yellow: "yellow_FOR_SUBAGENTS_ONLY",
    purple: "purple_FOR_SUBAGENTS_ONLY",
    orange: "orange_FOR_SUBAGENTS_ONLY",
    pink: "pink_FOR_SUBAGENTS_ONLY",
    cyan: "cyan_FOR_SUBAGENTS_ONLY",
  } as const
  const nameColor = colors[agent?.color as keyof typeof colors] ?? "cyan_FOR_SUBAGENTS_ONLY"
  return (
    <OffscreenFreeze>
      <Box flexDirection="column" marginBottom={1}>
        <Box>
          <Text>Viewing </Text>
          <Text color={nameColor} bold>@{task.name ?? "agent"}</Text>
          <Text dimColor>
            {" · "}
            <KeyboardShortcutHint shortcut="esc" action="return" />
          </Text>
        </Box>
        <Text dimColor>{task.prompt ?? task.description}</Text>
      </Box>
    </OffscreenFreeze>
  )
}
