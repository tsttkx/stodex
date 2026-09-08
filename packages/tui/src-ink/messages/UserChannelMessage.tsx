import { Box, Text } from "@anthropic/ink"
import React from "react"
import { truncateToWidth } from "../claude/truncate"

export function UserChannelMessage({ text, addMargin = true }: { text: string; addMargin?: boolean }) {
  const match = /<channel\s+source="([^"]+)"([^>]*)>\n?([\s\S]*?)\n?<\/channel>/.exec(text)
  if (!match) return null
  const source = match[1] ?? ""
  const user = /\buser="([^"]+)"/.exec(match[2] ?? "")?.[1]
  const body = truncateToWidth((match[3] ?? "").trim().replace(/\s+/g, " "), 60)
  const displaySource = source.slice(source.lastIndexOf(":") + 1)
  return (
    <Box marginTop={addMargin ? 1 : 0}>
      <Text><Text color="suggestion">↪</Text> <Text dimColor>{displaySource}{user ? ` · ${user}` : ""}:</Text> {body}</Text>
    </Box>
  )
}
