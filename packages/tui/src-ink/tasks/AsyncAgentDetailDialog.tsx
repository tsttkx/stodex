import { Box, Byline, Dialog, KeyboardShortcutHint, Text, type KeyboardEvent, useKeybindings } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import { UserPlanMessage } from "../messages/UserPlanMessage"
import { useElapsedTime } from "../useElapsedTime"
import type { LocalAgentTask, TaskStatus } from "./types"

/** Claude Code's AsyncAgentDetailDialog adapted to Stodex projected child-session data. */
export function AsyncAgentDetailDialog({
  agent,
  onDone,
  onKillAgent,
  onBack,
  onForeground,
}: {
  agent: LocalAgentTask
  onDone: () => void
  onKillAgent?: () => void
  onBack?: () => void
  onForeground?: () => void
}) {
  const elapsedTime = useElapsedTime(agent.startTime, agent.status === "running", 1000, 0, agent.endTime)
  const stoppable = agent.status === "running" || agent.status === "paused" || agent.status === "permission"
  useKeybindings(
    {
      "confirm:yes": onDone,
    },
    { context: "Confirmation" },
  )
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === " ") {
      event.preventDefault()
      onDone()
      return
    }
    if (event.key === "left" && onBack) {
      event.preventDefault()
      onBack()
      return
    }
    if (event.key === "x" && stoppable && onKillAgent) {
      event.preventDefault()
      onKillAgent()
      return
    }
    if (event.key === "f" && onForeground) {
      event.preventDefault()
      onForeground()
    }
  }
  const planContent = extractTag(agent.prompt ?? "", "plan")
  const prompt = agent.prompt ?? agent.description
  const displayPrompt = prompt.length > 300 ? `${prompt.substring(0, 297)}…` : prompt
  const recentActivities = agent.recentActivities ?? []
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title={<Text>{agent.name ?? "agent"} › {agent.description || "Async agent"}</Text>}
        subtitle={
          <Text>
            {agent.status !== "running" ? (
              <Text color={taskStatusColor(agent.status)}>
                {taskStatusIcon(agent.status)}{" "}
                {taskStatusLabel(agent.status)}
                {" · "}
              </Text>
            ) : null}
            <Text dimColor>
              {elapsedTime}
              {agent.tokenCount ? <> · {formatNumber(agent.tokenCount)} tokens</> : null}
              {agent.model ? <> · {agent.model}</> : null}
              {agent.toolUseCount > 0
                ? <> · {agent.toolUseCount} {agent.toolUseCount === 1 ? "tool" : "tools"}</>
                : null}
            </Text>
          </Text>
        }
        onCancel={onDone}
        color="background"
        inputGuide={(exitState) =>
          exitState.pending ? (
            <Text>Press {exitState.keyName} again to exit</Text>
          ) : (
            <Byline>
              {onBack ? <KeyboardShortcutHint shortcut="←" action="go back" /> : null}
              <KeyboardShortcutHint shortcut="Esc/Enter/Space" action="close" />
              {stoppable && onKillAgent
                ? <KeyboardShortcutHint shortcut="x" action="stop" />
                : null}
              {onForeground ? <KeyboardShortcutHint shortcut="f" action="foreground" /> : null}
            </Byline>
          )
        }
      >
        <Box flexDirection="column">
          {agent.status === "running" && recentActivities.length ? (
            <Box flexDirection="column">
              <Text bold dimColor>Current</Text>
              <Text wrap="truncate-end">{recentActivities.at(-1)?.label}</Text>
            </Box>
          ) : null}
          {recentActivities.length ? (
            <Box flexDirection="column" marginTop={agent.status === "running" ? 1 : 0}>
              <Text bold dimColor>Activity</Text>
              {recentActivities.map((activity, index) => (
                <Text
                  key={`${activity.startedAt ?? "activity"}:${activity.label}:${index}`}
                  dimColor={index < recentActivities.length - 1}
                  wrap="truncate-end"
                >
                  {index === recentActivities.length - 1 ? "› " : "  "}{activity.label}
                </Text>
              ))}
            </Box>
          ) : null}
          {planContent ? (
            <UserPlanMessage text={planContent} />
          ) : (
            <Box flexDirection="column" marginTop={1}>
              <Text bold dimColor>Prompt</Text>
              <Text wrap="wrap">{displayPrompt}</Text>
            </Box>
          )}
          {agent.status === "completed" && agent.result ? (
            <Box flexDirection="column" marginTop={1}>
              <Text bold dimColor>Result</Text>
              <Text wrap="wrap">{agent.result}</Text>
            </Box>
          ) : null}
          {agent.queuedCount > 0 ? (
            <Box flexDirection="column" marginTop={1}>
              <Text bold dimColor>Queued</Text>
              <Text>{agent.queuedCount} pending {agent.queuedCount === 1 ? "input" : "inputs"}</Text>
            </Box>
          ) : null}
          {agent.files?.length ? (
            <Box flexDirection="column" marginTop={1}>
              <Text bold dimColor>Files</Text>
              {agent.files.map((file, index) => <Text key={`${file}:${index}`} wrap="truncate-end">{file}</Text>)}
            </Box>
          ) : null}
          {agent.status === "failed" && agent.error ? (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color="error">Error</Text>
              <Text color="error" wrap="wrap">{agent.error}</Text>
            </Box>
          ) : null}
        </Box>
      </Dialog>
    </Box>
  )
}

function extractTag(value: string, tag: string) {
  return value.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"))?.[1]?.trim()
}

function taskStatusIcon(status: TaskStatus) {
  if (status === "completed") return figures.tick
  if (status === "failed" || status === "killed") return figures.cross
  if (status === "running") return figures.play
  return figures.bullet
}

function taskStatusColor(status: TaskStatus) {
  if (status === "completed") return "success" as const
  if (status === "failed") return "error" as const
  if (status === "killed" || status === "permission") return "warning" as const
  return "background" as const
}

function taskStatusLabel(status: TaskStatus) {
  if (status === "completed") return "Completed"
  if (status === "failed") return "Failed"
  if (status === "killed") return "Stopped"
  if (status === "paused") return "Paused"
  if (status === "permission") return "Waiting for permission"
  return "Running"
}

function formatNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}
