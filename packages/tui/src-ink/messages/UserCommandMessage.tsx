import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserCommandMessage({ text }: { text: string }) {
  if (!text.trim()) return null
  const command = text.startsWith("/") ? text : `/${text}`
  return <Box marginTop={1} backgroundColor="userMessageBackground" paddingRight={1}><Text color="subtle">› </Text><Text>{command}</Text></Box>
}
