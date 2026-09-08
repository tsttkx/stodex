import { Box, Text } from "@anthropic/ink"
import React from "react"
import { CtrlOToExpand } from "../claude/CtrlOToExpand"
import { Markdown } from "../markdown"

type Props = {
  param: { type: "thinking"; thinking: string }
  addMargin: boolean
  isTranscriptMode: boolean
  verbose: boolean
  hideInTranscript?: boolean
}

export function AssistantThinkingMessage({
  param: { thinking },
  addMargin = false,
  isTranscriptMode,
  verbose,
  hideInTranscript = false,
}: Props) {
  if (!thinking || hideInTranscript) return null

  const shouldShowFullThinking = isTranscriptMode || verbose
  const label = "∴ Thinking"

  if (!shouldShowFullThinking) {
    return (
      <Box marginTop={addMargin ? 1 : 0}>
        <Text dimColor italic>
          {label} <CtrlOToExpand />
        </Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1} marginTop={addMargin ? 1 : 0} width="100%">
      <Text dimColor italic>{label}…</Text>
      <Box paddingLeft={2}>
        <Markdown dimColor>{thinking}</Markdown>
      </Box>
    </Box>
  )
}
