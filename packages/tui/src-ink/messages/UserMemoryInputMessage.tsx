import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserMemoryInputMessage({ text }: { text: string }) {
  if (!text.trim()) return null
  return <Box flexDirection="column" marginTop={1}><Text><Text color="remember">#</Text><Text backgroundColor="memoryBackgroundColor"> {text} </Text></Text><Text dimColor>Got it.</Text></Box>
}
