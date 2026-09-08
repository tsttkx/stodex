import { Box, Text } from "@anthropic/ink"
import React from "react"

export function CompactBoundaryMessage() {
  return <Box marginY={1}><Text dimColor>✻ Conversation compacted (ctrl+o for history)</Text></Box>
}
