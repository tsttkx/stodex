import { Box, Text } from "@anthropic/ink"
import React from "react"
import { useSelectedMessageBg } from "../message-actions"

const MAX_DISPLAY_CHARS = 10_000
const TRUNCATE_HEAD_CHARS = 2_500
const TRUNCATE_TAIL_CHARS = 2_500

/** Claude's user prompt message boundary, with Stodex text already normalized. */
export function UserPromptMessage({ text }: { text: string }) {
  const selectedBackground = useSelectedMessageBg()
  if (!text) return null
  const displayText = truncatePrompt(text)
  return <Box flexDirection="column" marginTop={1} backgroundColor={selectedBackground ?? "userMessageBackground"} paddingRight={1}><Text>{displayText}</Text></Box>
}

function truncatePrompt(text: string) {
  if (text.length <= MAX_DISPLAY_CHARS) return text
  const head = text.slice(0, TRUNCATE_HEAD_CHARS)
  const tail = text.slice(-TRUNCATE_TAIL_CHARS)
  const hiddenLines = text.slice(TRUNCATE_HEAD_CHARS, -TRUNCATE_TAIL_CHARS).split("\n").length - 1
  return `${head}\n… +${hiddenLines} lines …\n${tail}`
}
