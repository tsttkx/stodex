import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { QueuedCommand } from "./commandQueue"
import { isQueuedCommandVisible } from "./commandQueue"

export function PromptInputQueuedCommands({ commands }: { commands: readonly QueuedCommand[] }) {
  if (commands.length === 0) return null
  const visible = commands.filter((command) => isQueuedCommandVisible(command) && !isIdleNotification(command.value))
  const notifications = visible.filter((command) => command.mode === "task-notification")
  const other = visible.filter((command) => command.mode !== "task-notification")
  const displayed = notifications.length <= 3
    ? [...other, ...notifications]
    : [
        ...other,
        ...notifications.slice(0, 2),
        { id: -1, value: `+${notifications.length - 2} more tasks completed`, mode: "task-notification" as const, priority: "later" as const },
      ]
  if (displayed.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={1} paddingX={2}>
      <Text color="warning">Queued messages · {displayed.length}</Text>
      {displayed.map((command, index) => (
        <Box key={String(index) + ":" + command.id} paddingLeft={2}>
          <Text dimColor wrap="truncate-end">{index + 1}. {command.value.replace(/\n/g, " ↵ ")}</Text>
        </Box>
      ))}
    </Box>
  )
}

function isIdleNotification(value: string) {
  try {
    return (JSON.parse(value) as { type?: unknown }).type === "idle_notification"
  } catch {
    return false
  }
}
