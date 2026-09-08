import { Box, Text } from "@anthropic/ink"
import React from "react"
import { useSelectedMessageBg } from "../message-actions"

export function SystemTextMessage({ text }: { text: string }) {
  const selectedBackground = useSelectedMessageBg()
  return <Box backgroundColor={selectedBackground}><Text dimColor>{text}</Text></Box>
}
