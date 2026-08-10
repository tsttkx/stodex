import { Box, NoSelect, ScrollBox, Text, useHasSelection } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import React, { useMemo, useState } from "react"
import { useAppState } from "./state"

const glyph: Record<string, string> = {
  blocked: "⊘",
  awaiting_approval: "⚑",
  running: "▸",
  pending_review: "◇",
  pending: "·",
  completed: "✓",
  cancelled: "×",
}

export function StaticWorkflow({
  scrollRef,
  onHover,
}: {
  scrollRef: React.RefObject<ScrollBoxHandle | null>
  onHover: (hovered: boolean) => void
}) {
  const coordinator = useAppState((state) => state.coordinator)
  const [expanded, setExpanded] = useState(false)
  const hasSelection = useHasSelection()
  const execution = coordinator?.execution
  const tasks = coordinator?.tasks ?? []
  const counts = useMemo(
    () => Object.fromEntries(["completed", "running", "pending_review", "blocked", "awaiting_approval"].map(
      (status) => [status, tasks.filter((task) => task.status === status).length],
    )),
    [tasks],
  )
  if (!execution || tasks.length === 0 || !["active", "pausing", "paused", "cancelling"].includes(execution.status)) return null
  return (
    <Box
      flexDirection="column"
      paddingTop={1}
      flexShrink={0}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
    >
      <Box onClick={() => {
        if (!hasSelection) setExpanded((value) => !value)
      }}>
        <NoSelect><Text color={execution.status === "active" ? "success" : "warning"}>◆ </Text></NoSelect>
        <Text dimColor>Static Workflow {counts.completed}/{tasks.length}</Text>
        {execution.status !== "active" ? <Text color="warning"> {execution.status}</Text> : null}
        {counts.running ? <Text color="success"> ▸{counts.running}</Text> : null}
        {counts.pending_review ? <Text dimColor> ◇{counts.pending_review}</Text> : null}
        {counts.blocked ? <Text color="error"> ⊘{counts.blocked}</Text> : null}
        {counts.awaiting_approval ? <Text color="warning"> ⚑{counts.awaiting_approval}</Text> : null}
      </Box>
      {expanded ? (
        <ScrollBox ref={scrollRef} height={Math.min(7, tasks.length)} flexDirection="column">
          {tasks.map((task) => <StaticWorkflowTask key={task.id} task={task} />)}
        </ScrollBox>
      ) : null}
    </Box>
  )
}

function StaticWorkflowTask({ task }: { task: CoordinatorTaskSnapshot }) {
  const annotation = [
    typeof task.retryCount === "number" && task.retryCount > 0 ? `返工${task.retryCount}` : undefined,
    task.reviewEscalated ? "审查↑full" : undefined,
    task.status === "awaiting_approval" ? "等待用户批准" : undefined,
    task.blockedReason,
  ].filter(Boolean).join(" · ")
  const color = task.status === "blocked" ? "error" : task.status === "awaiting_approval" ? "warning" :
    task.status === "running" || task.status === "pending_review" ? "success" : "inactive"
  return (
    <Box flexDirection="row" paddingLeft={2}>
      <NoSelect><Text color={color}>{glyph[task.status] ?? "?"} </Text></NoSelect>
      <Text dimColor={task.status === "completed" || task.status === "cancelled"} wrap="truncate-end">
        {task.title}{annotation ? <Text color="warning"> {annotation}</Text> : null}
      </Text>
    </Box>
  )
}
