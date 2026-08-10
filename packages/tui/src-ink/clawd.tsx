import { Box, Text } from "@anthropic/ink"
import React from "react"

export function Clawd() {
  return (
    <Box flexDirection="column">
      <Text>
        <Text color="clawd_body"> ▐</Text>
        <Text color="clawd_body" backgroundColor="clawd_background">▛███▜</Text>
        <Text color="clawd_body">▌</Text>
      </Text>
      <Text>
        <Text color="clawd_body">▝▜</Text>
        <Text color="clawd_body" backgroundColor="clawd_background">█████</Text>
        <Text color="clawd_body">▛▘</Text>
      </Text>
      <Text color="clawd_body">{"  "}▘▘ ▝▝{"  "}</Text>
    </Box>
  )
}
