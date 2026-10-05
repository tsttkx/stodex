import { Box, Text, useAnimationFrame, useTerminalSize } from "@anthropic/ink"
import type { LocalWorkflowTask } from "../tasks/types"
import { formatDuration } from "../../src-claude/utils/format"
import { useSelectionWindow } from "../../src-ccb/workflow/panel/useSelectionWindow"
import { STATUS_DOT } from "../../src-ccb/workflow/panel/status"

export function WorkflowStatusRows({
  tasks,
  selectedID,
  onOpen,
}: {
  tasks: LocalWorkflowTask[]
  selectedID?: string
  onOpen: (task: LocalWorkflowTask) => void
}) {
  const [clockRef] = useAnimationFrame(1000)
  const { rows } = useTerminalSize()
  const window = useSelectionWindow(
    Math.max(
      0,
      tasks.findIndex((task) => task.id === selectedID),
    ),
    tasks.length,
    Math.max(1, Math.floor(rows / 4)),
  )
  if (!tasks.length) return null
  return (
    <Box ref={clockRef} marginTop={1} flexDirection="column" width="100%">
      {tasks.slice(window.start, window.end).map((task) => (
        <Box key={task.id} width="100%" paddingRight={2} onClick={() => onOpen(task)}>
          <Box flexGrow={1} flexBasis={0} minWidth={6} marginRight={1}>
            <Text color={selectedID === task.id ? "permission" : "subtle"} wrap="truncate-end">
              {selectedID === task.id ? "❯ " : "  "}
              <Text
                color={
                  task.status === "completed"
                    ? "success"
                    : task.status === "killed" || task.status === "failed"
                      ? "error"
                      : task.status === "paused" || task.status === "permission"
                        ? "warning"
                        : "subtle"
                }
              >
                {task.status === "completed" || task.status === "failed" ? STATUS_DOT[task.status] : "◯"}
              </Text>{" "}
              {task.workflowName}
              {task.description ? `  ${task.description}` : ""}
            </Text>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text dimColor wrap="truncate-end">
              {task.summary} done · {formatDuration(Math.max(0, (task.endTime ?? Date.now()) - task.startTime))}
              {task.tokenCount
                ? ` · ↓ ${task.tokenCount >= 1000 ? `${(task.tokenCount / 1000).toFixed(1)}k` : task.tokenCount} tokens`
                : ""}
              {selectedID === task.id && ["running", "paused", "permission"].includes(task.status)
                ? " · x to stop"
                : ""}
            </Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}
