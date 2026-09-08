import { Box, Text } from "@anthropic/ink"
import React from "react"

type Props = {
  mode: "prompt" | "bash"
  vimMode?: "INSERT" | "NORMAL"
  delivery: "steer" | "queue"
  isLoading: boolean
}

/**
 * Claude's prompt footer keeps the input mode visible while the prompt is
 * active. The Stodex boundary adds the durable delivery mode and Vim state;
 * no Claude platform services are required here.
 */
export function PromptInputModeIndicator({ mode, vimMode, delivery, isLoading }: Props) {
  const label = vimMode === "NORMAL" ? "NORMAL" : mode === "bash" ? "BASH" : delivery === "queue" ? "QUEUE" : undefined
  if (!label) return null
  return (
    <Box paddingX={2}>
      <Text dimColor={isLoading}>
        {label}
        {delivery === "queue" && label !== "QUEUE" ? " · QUEUE" : ""}
      </Text>
    </Box>
  )
}
