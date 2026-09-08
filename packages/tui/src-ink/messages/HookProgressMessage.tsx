import { Box, Text } from "@anthropic/ink"
import React from "react"
import { MessageResponse } from "../message-response"
import type { SessionHookActivity } from "../state"

type Props = {
  hookEvent: string
  activities: SessionHookActivity[]
  toolUseID: string
  isTranscriptMode?: boolean
}

export function HookProgressMessage({
  hookEvent,
  activities,
  toolUseID,
  isTranscriptMode,
}: Props): React.ReactNode {
  const matching = activities.filter(
    (activity) => activity.toolUseID === toolUseID && activity.hookEvent === hookEvent,
  )
  const inProgressHookCount = matching.length
  const resolvedHookCount = matching.filter((activity) => activity.resolved).length
  if (inProgressHookCount === 0) return null

  if (hookEvent === "PreToolUse" || hookEvent === "PostToolUse") {
    if (isTranscriptMode) {
      return (
        <MessageResponse>
          <Box flexDirection="row">
            <Text dimColor>{inProgressHookCount} </Text>
            <Text dimColor bold>{hookEvent}</Text>
            <Text dimColor>{inProgressHookCount === 1 ? " hook" : " hooks"} ran</Text>
          </Box>
        </MessageResponse>
      )
    }
    return null
  }

  if (resolvedHookCount === inProgressHookCount) return null

  return (
    <MessageResponse>
      <Box flexDirection="row">
        <Text dimColor>Running </Text>
        <Text dimColor bold>{hookEvent}</Text>
        <Text dimColor>{inProgressHookCount === 1 ? " hook…" : " hooks…"}</Text>
      </Box>
    </MessageResponse>
  )
}
