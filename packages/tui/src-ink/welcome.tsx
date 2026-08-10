import { Box, Text, useTerminalSize } from "@anthropic/ink"
import React from "react"
import { Clawd } from "./clawd"
import { selectAgent, selectModel, selectSession, useAppState } from "./state"
import { truncateToWidth } from "./ccb/truncate"

export function Welcome() {
  const columns = useTerminalSize().columns
  const model = useAppState(selectModel)
  const variant = useAppState((state) => {
    const value = state.variant ?? selectSession(state)?.model?.variant ?? selectAgent(state)?.variant
    return value === "default" ? undefined : value
  })
  const directory = useAppState((state) => selectSession(state)?.directory)
  const textWidth = Math.max(columns - 15, 20)
  return (
    <Box flexDirection="row" gap={2} alignItems="center">
      <Clawd />
      <Box flexDirection="column">
        <Text bold>Stodex</Text>
        <Text dimColor>{truncateToWidth(`${model?.model.name ?? "Starting"}${variant ? ` · ${variant}` : ""}`, textWidth)}</Text>
        <Text dimColor>{truncateToWidth(directory ?? process.cwd(), textWidth)}</Text>
      </Box>
    </Box>
  )
}
