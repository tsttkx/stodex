import { Box, Text } from "@anthropic/ink"
import React from "react"
import { Markdown } from "../markdown"

export function UserPlanMessage({ text }: { text: string }) {
  if (!text.trim()) return null
  return <Box flexDirection="column" borderStyle="round" borderColor="planMode" marginTop={1} paddingX={1}><Text bold color="planMode">Plan to implement</Text><Markdown>{text}</Markdown></Box>
}
