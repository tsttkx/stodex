import { Box, stringWidth, Text } from "@anthropic/ink"
import React from "react"
import { workflowAgentVisual } from "./status"
import type { WorkflowStatus } from "./status"

const LABEL_MAX = 18

export type WorkflowAgentRow = {
  id: string
  label: string
  phase?: string
  status: WorkflowStatus
  state?: string
  model?: string
  tokenCount?: number
  toolCount?: number
}

export function truncateLabel(raw: string, max: number) {
  if (stringWidth(raw) <= max) return raw
  const suffix = raw.match(/#\d+$/)?.[0]
  if (!suffix) return sliceDisplayWidth(raw, max)
  const available = max - stringWidth(suffix) - stringWidth("…")
  if (available <= 0) return sliceDisplayWidth(raw, max)
  return `${sliceDisplayWidth(raw.slice(0, raw.length - suffix.length), available)}…${suffix}`
}

export function AgentList({
  agents,
  selectedIndex,
  focused,
  showMeta = true,
  showStatus = false,
  labelMax = LABEL_MAX,
}: {
  agents: WorkflowAgentRow[]
  selectedIndex: number
  focused: boolean
  showMeta?: boolean
  showStatus?: boolean
  labelMax?: number
}) {
  if (agents.length === 0) return <Text color="subtle">No agents started</Text>
  return (
    <Box width="100%" flexDirection="column">
      {agents.map((agent, index) => {
        const visual = workflowAgentVisual(agent.status)
        const selected = index === selectedIndex
        const highlighted = selected && focused
        const label = `${agent.phase ? `${agent.phase} · ` : ""}${agent.label}`
        return (
          <Box
            key={agent.id}
            width="100%"
            height={1}
            flexShrink={0}
            overflow="hidden"
            backgroundColor={highlighted ? "selectionBg" : undefined}
            justifyContent="space-between"
          >
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text color={visual.color}>{visual.mark}</Text>
              <Text wrap="truncate-end"> {truncateLabel(label, labelMax)}</Text>
            </Box>
            {showStatus ? <Text color={visual.color}> {agentStatusText(agent)}</Text> : null}
            {!showStatus && showMeta ? <Text color="subtle">{agentMetaText(agent)}</Text> : null}
          </Box>
        )
      })}
    </Box>
  )
}

function agentStatusText(agent: WorkflowAgentRow) {
  if (agent.state === "pending") return "pending"
  if (agent.state === "waiting" || agent.status === "permission") return "waiting"
  return agent.status
}

function sliceDisplayWidth(raw: string, max: number) {
  let width = 0
  let value = ""
  for (const character of raw) {
    const next = width + stringWidth(character)
    if (next > max) break
    width = next
    value += character
  }
  return value
}

function agentMetaText(agent: WorkflowAgentRow) {
  return [agent.model, `${formatTokenCount(agent.tokenCount)} tok`, `${agent.toolCount ?? 0} tool`]
    .filter((part): part is string => Boolean(part))
    .join(" · ")
}

function formatTokenCount(value: number | undefined) {
  if (!value) return "0"
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
}
