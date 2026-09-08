import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserBashInputMessage({ command }: { command: string }) {
  if (!command.trim()) return null
  return <Box flexDirection="row" marginTop={1} backgroundColor="bashMessageBackgroundColor" paddingRight={1}><Text color="bashBorder">! </Text><Text color="text">{command}</Text></Box>
}
