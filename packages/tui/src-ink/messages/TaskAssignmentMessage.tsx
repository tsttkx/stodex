import * as React from "react"
import { Box, Text } from "@anthropic/ink"
import { isTaskAssignment } from "../claude/teammateMailbox"

export function TaskAssignmentDisplay({ assignment }: { assignment: NonNullable<ReturnType<typeof isTaskAssignment>> }): React.ReactNode {
  return <Box flexDirection="column" marginY={1}><Box borderStyle="round" borderColor="cyan_FOR_SUBAGENTS_ONLY" flexDirection="column" paddingX={1} paddingY={1}><Box marginBottom={1}><Text color="cyan_FOR_SUBAGENTS_ONLY" bold>Task #{assignment.taskId} assigned by {assignment.assignedBy}</Text></Box><Box><Text bold>{assignment.subject}</Text></Box>{assignment.description ? <Box marginTop={1}><Text dimColor>{assignment.description}</Text></Box> : null}</Box></Box>
}

export function tryRenderTaskAssignmentMessage(text: string): React.ReactNode | null {
  const assignment = isTaskAssignment(text)
  return assignment ? <TaskAssignmentDisplay assignment={assignment} /> : null
}

export function getTaskAssignmentSummary(text: string): string | null {
  const assignment = isTaskAssignment(text)
  return assignment ? `[Task Assigned] #${assignment.taskId} - ${assignment.subject}` : null
}
