import { Box, Byline, Dialog, KeyboardShortcutHint, Text, type KeyboardEvent } from "@anthropic/ink"
import React from "react"
import { useElapsedTime } from "../useElapsedTime"
import type { LocalDreamTask } from "./types"

const VISIBLE_TURNS = 6

export function DreamDetailDialog({
  task,
  onDone,
  onBack,
  onKill,
}: {
  task: LocalDreamTask
  onDone: () => void
  onBack?: () => void
  onKill?: () => void
}) {
  const elapsedTime = useElapsedTime(task.startTime, task.status === "running", 1000, 0, task.endTime)
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "return" || event.key === " ") {
      event.preventDefault()
      onDone()
      return
    }
    if (event.key === "left" && onBack) {
      event.preventDefault()
      onBack()
      return
    }
    if (event.key === "x" && task.status === "running" && onKill) {
      event.preventDefault()
      onKill()
    }
  }
  const visibleTurns = task.turns.filter((turn) => turn.text !== "")
  const shown = visibleTurns.slice(-VISIBLE_TURNS)
  const hidden = visibleTurns.length - shown.length
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title="Memory consolidation"
        subtitle={
          <Text dimColor>
            {elapsedTime} · reviewing {task.sessionsReviewing}{" "}
            {task.sessionsReviewing === 1 ? "session" : "sessions"}
            {task.filesTouched.length > 0
              ? ` · ${task.filesTouched.length} ${task.filesTouched.length === 1 ? "file" : "files"} touched`
              : ""}
          </Text>
        }
        onCancel={onDone}
        color="background"
        inputGuide={(exitState) =>
          exitState.pending ? (
            <Text>Press {exitState.keyName} again to exit</Text>
          ) : (
            <Byline>
              {onBack ? <KeyboardShortcutHint key="back" shortcut="←" action="go back" /> : null}
              <KeyboardShortcutHint key="close" shortcut="Esc/Enter/Space" action="close" />
              {task.status === "running" && onKill
                ? <KeyboardShortcutHint key="stop" shortcut="x" action="stop" />
                : null}
            </Byline>
          )
        }
      >
        <Box flexDirection="column" gap={1}>
          <Text>
            <Text bold>Status:</Text>{" "}
            <Text color={task.status === "running" ? "background" : task.status === "completed" ? "success" : "error"}>
              {task.status}
            </Text>
          </Text>
          {shown.length === 0 ? (
            <Text dimColor>{task.status === "running" ? "Starting…" : "(no text output)"}</Text>
          ) : (
            <>
              {hidden > 0 ? <Text dimColor>({hidden} earlier {hidden === 1 ? "turn" : "turns"})</Text> : null}
              {shown.map((turn, index) => (
                <Box key={index} flexDirection="column">
                  <Text wrap="wrap">{turn.text}</Text>
                  {turn.toolUseCount > 0
                    ? <Text dimColor>{"  "}({turn.toolUseCount} {turn.toolUseCount === 1 ? "tool" : "tools"})</Text>
                    : null}
                </Box>
              ))}
            </>
          )}
          {task.error ? <Text color="error">{task.error}</Text> : null}
        </Box>
      </Dialog>
    </Box>
  )
}
