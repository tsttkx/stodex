import * as React from "react"
import { Box, Text } from "@anthropic/ink"
import { Markdown } from "../markdown"
import {
  isIdleNotification,
  isPlanApprovalRequest,
  isPlanApprovalResponse,
} from "../claude/teammateMailbox"
import { getShutdownMessageSummary } from "./ShutdownMessage"
import { getTaskAssignmentSummary } from "./TaskAssignmentMessage"

export function PlanApprovalRequestDisplay({ request }: { request: NonNullable<ReturnType<typeof isPlanApprovalRequest>> }): React.ReactNode {
  return (
    <Box flexDirection="column" marginY={1}>
      <Box borderStyle="round" borderColor="planMode" flexDirection="column" paddingX={1}>
        <Box marginBottom={1}><Text color="planMode" bold>Plan Approval Request from {request.from}</Text></Box>
        <Box borderStyle="dashed" borderColor="subtle" borderLeft={false} borderRight={false} flexDirection="column" paddingX={1} marginBottom={1}>
          <Markdown>{request.planContent}</Markdown>
        </Box>
        <Text dimColor>Plan file: {request.planFilePath}</Text>
      </Box>
    </Box>
  )
}

export function PlanApprovalResponseDisplay({ response, senderName }: { response: NonNullable<ReturnType<typeof isPlanApprovalResponse>>; senderName: string }): React.ReactNode {
  if (response.approved) {
    return <Box flexDirection="column" marginY={1}><Box borderStyle="round" borderColor="success" flexDirection="column" paddingX={1} paddingY={1}><Box><Text color="success" bold>✓ Plan Approved by {senderName}</Text></Box><Box marginTop={1}><Text>You can now proceed with implementation. Your plan mode restrictions have been lifted.</Text></Box></Box></Box>
  }
  return <Box flexDirection="column" marginY={1}><Box borderStyle="round" borderColor="error" flexDirection="column" paddingX={1} paddingY={1}><Box><Text color="error" bold>✗ Plan Rejected by {senderName}</Text></Box>{response.feedback ? <Box marginTop={1} borderStyle="dashed" borderColor="subtle" borderLeft={false} borderRight={false} paddingX={1}><Text>Feedback: {response.feedback}</Text></Box> : null}<Box marginTop={1}><Text dimColor>Please revise your plan based on the feedback and call ExitPlanMode again.</Text></Box></Box></Box>
}

export function tryRenderPlanApprovalMessage(text: string, senderName: string): React.ReactNode | null {
  const request = isPlanApprovalRequest(text)
  if (request) return <PlanApprovalRequestDisplay request={request} />
  const response = isPlanApprovalResponse(text)
  if (response) return <PlanApprovalResponseDisplay response={response} senderName={senderName} />
  return null
}

export function formatTeammateMessageContent(text: string): string {
  const request = isPlanApprovalRequest(text)
  if (request) return `[Plan Approval Request from ${request.from}]`
  const response = isPlanApprovalResponse(text)
  if (response) return response.approved ? "[Plan Approved] You can now proceed with implementation" : `[Plan Rejected] ${response.feedback || "Please revise your plan"}`
  const shutdownSummary = getShutdownMessageSummary(text)
  if (shutdownSummary) return shutdownSummary
  const idle = isIdleNotification(text)
  if (idle) return ["Agent idle", idle.completedTaskId ? `Task ${idle.completedTaskId} ${idle.completedStatus || "completed"}` : "", idle.summary ? `Last DM: ${idle.summary}` : ""].filter(Boolean).join(" · ")
  const assignmentSummary = getTaskAssignmentSummary(text)
  if (assignmentSummary) return assignmentSummary
  return text
}
