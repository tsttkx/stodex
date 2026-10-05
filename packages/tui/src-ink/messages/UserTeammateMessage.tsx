import { Box, Text, type TextProps } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import { Markdown } from "../markdown"
import { formatTeammateMessageContent, tryRenderPlanApprovalMessage } from "./PlanApprovalMessage"
import { tryRenderShutdownMessage } from "./ShutdownMessage"
import { tryRenderTaskAssignmentMessage } from "./TaskAssignmentMessage"
import { isShutdownApproved } from "../claude/teammateMailbox"

type Props = { text: string; addMargin?: boolean; isTranscriptMode?: boolean }
type Parsed = { teammateID: string; color?: TextProps["color"]; summary?: string; content: string }

const MESSAGE_RE =
  /<teammate-message\s+teammate_id="([^"]+)"(?:\s+color="([^"]+)")?(?:\s+summary="([^"]+)")?>\n?([\s\S]*?)\n?<\/teammate-message>/g

export function UserTeammateMessage({ text, addMargin = true, isTranscriptMode = false }: Props) {
  const messages = [...text.matchAll(MESSAGE_RE)].flatMap((match): Parsed[] => {
    if (!match[1] || !match[4]) return []
    return [
      {
        teammateID: match[1],
        color: match[2] as TextProps["color"] | undefined,
        summary: match[3],
        content: match[4].trim(),
      },
    ]
  })
  if (messages.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={addMargin ? 1 : 0} width="100%">
      {messages.map((message, index) => (
        <TeammateMessage key={`${message.teammateID}:${index}`} message={message} isTranscriptMode={isTranscriptMode} />
      ))}
    </Box>
  )
}

function TeammateMessage({ message, isTranscriptMode }: { message: Parsed; isTranscriptMode: boolean }) {
  if (isShutdownApproved(message.content)) return null
  try {
    const parsed = JSON.parse(message.content) as { type?: unknown; taskId?: unknown; taskSubject?: unknown } | null
    if (parsed?.type === "teammate_terminated" || parsed?.type === "idle_notification") return null
    if (
      parsed?.type === "task_completed" &&
      (typeof parsed.taskId === "string" || typeof parsed.taskId === "number") &&
      (parsed.taskSubject === undefined || typeof parsed.taskSubject === "string")
    ) {
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text color={message.color ?? "suggestion"}>
            @{message.teammateID}
            {figures.pointer}
          </Text>
          <Box paddingLeft={2}>
            <Text color="success">✓</Text>
            <Text>
              {" "}
              Completed task #{parsed.taskId}
              {parsed.taskSubject ? <Text dimColor> ({parsed.taskSubject})</Text> : null}
            </Text>
          </Box>
        </Box>
      )
    }
  } catch {
    // Plain teammate text follows the CCB rendering path.
  }
  const plan = tryRenderPlanApprovalMessage(message.content, message.teammateID)
  if (plan) return <React.Fragment>{plan}</React.Fragment>
  const shutdown = tryRenderShutdownMessage(message.content)
  if (shutdown) return <React.Fragment>{shutdown}</React.Fragment>
  const assignment = tryRenderTaskAssignmentMessage(message.content)
  if (assignment) return <React.Fragment>{assignment}</React.Fragment>
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color={message.color ?? "suggestion"}>
          @{message.teammateID}
          {figures.pointer}
        </Text>
        {message.summary ? <Text> {message.summary}</Text> : null}
      </Box>
      {isTranscriptMode ? (
        <Box paddingLeft={2}>
          <Markdown>{message.content}</Markdown>
        </Box>
      ) : (
        <Box paddingLeft={2}>
          <Text dimColor>{formatTeammateMessageContent(message.content)}</Text>
        </Box>
      )}
    </Box>
  )
}
