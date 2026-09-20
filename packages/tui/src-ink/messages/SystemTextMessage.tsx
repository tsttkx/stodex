import { Box, Text } from "@anthropic/ink"
import React from "react"
import { useSelectedMessageBg } from "../message-actions"

export function SystemTextMessage({ text, error = false }: { text: string; error?: boolean }) {
  const selectedBackground = useSelectedMessageBg()
  return <Box backgroundColor={selectedBackground}><Text dimColor={!error} color={error ? "error" : undefined}>{text}</Text></Box>
}
