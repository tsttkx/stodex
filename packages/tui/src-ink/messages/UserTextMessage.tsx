import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserTextMessage({ text }: { text: string }) {
  if (!text.trim()) return null
  return <Box flexDirection="column" marginTop={1} backgroundColor="userMessageBackground" paddingRight={1}><Text>{text}</Text></Box>
}
