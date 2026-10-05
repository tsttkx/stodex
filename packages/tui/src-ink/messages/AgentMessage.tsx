import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { Part } from "@stodex-ai/sdk/v2"

export function AgentMessage({ part }: { part: Extract<Part, { type: "agent" }> }) {
  return (
    <Box alignItems="flex-start" flexDirection="row" marginTop={1} width="100%">
      <Text color="suggestion">●</Text>
      <Text color="suggestion"> Agent · {part.name}</Text>
    </Box>
  )
}
