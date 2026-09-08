import React from "react"
import type { MessageBundle, SessionHookActivity } from "../state"
import { ToolMessage } from "../tool-message"

type ToolPart = Extract<MessageBundle["parts"][number], { type: "tool" }>

export function AssistantToolUseMessage({
  part,
  expanded,
  hookActivities,
  isTranscriptMode,
  suppressExpandHint,
}: {
  part: ToolPart
  expanded: boolean
  hookActivities: SessionHookActivity[]
  isTranscriptMode: boolean
  suppressExpandHint: boolean
}) {
  return (
    <ToolMessage
      part={part}
      contentExpanded={expanded}
      hookActivities={hookActivities}
      isTranscriptMode={isTranscriptMode}
      suppressExpandHint={suppressExpandHint}
    />
  )
}
