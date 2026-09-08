import * as React from "react"
import { Box, Text } from "@anthropic/ink"
import { isShutdownApproved, isShutdownRejected, isShutdownRequest } from "../claude/teammateMailbox"

export function ShutdownRequestDisplay({ request }: { request: NonNullable<ReturnType<typeof isShutdownRequest>> }): React.ReactNode {
  return <Box flexDirection="column" marginY={1}><Box borderStyle="round" borderColor="warning" flexDirection="column" paddingX={1} paddingY={1}><Box marginBottom={1}><Text color="warning" bold>Shutdown request from {request.from}</Text></Box>{request.reason ? <Box><Text>Reason: {request.reason}</Text></Box> : null}</Box></Box>
}

export function ShutdownRejectedDisplay({ response }: { response: NonNullable<ReturnType<typeof isShutdownRejected>> }): React.ReactNode {
  return <Box flexDirection="column" marginY={1}><Box borderStyle="round" borderColor="subtle" flexDirection="column" paddingX={1} paddingY={1}><Text color="subtle" bold>Shutdown rejected by {response.from}</Text><Box marginTop={1} borderStyle="dashed" borderColor="subtle" borderLeft={false} borderRight={false} paddingX={1}><Text>Reason: {response.reason}</Text></Box><Box marginTop={1}><Text dimColor>Teammate is continuing to work. You may request shutdown again later.</Text></Box></Box></Box>
}

export function tryRenderShutdownMessage(text: string): React.ReactNode | null {
  const request = isShutdownRequest(text)
  if (request) return <ShutdownRequestDisplay request={request} />
  if (isShutdownApproved(text)) return null
  const rejected = isShutdownRejected(text)
  return rejected ? <ShutdownRejectedDisplay response={rejected} /> : null
}

export function getShutdownMessageSummary(text: string): string | null {
  const request = isShutdownRequest(text)
  if (request) return `[Shutdown Request from ${request.from}]${request.reason ? ` ${request.reason}` : ""}`
  const approved = isShutdownApproved(text)
  if (approved) return `[Shutdown Approved] ${approved.from} is now exiting`
  const rejected = isShutdownRejected(text)
  return rejected ? `[Shutdown Rejected] ${rejected.from}: ${rejected.reason}` : null
}
