import { Box, getTheme, Text, useTheme } from "@anthropic/ink"
import type { MessageBundle } from "./state"
import { hasContextUsage } from "./context/data"

export function contextUsageMessage(messages: MessageBundle[]) {
  // Stop at the latest successful compaction even when older provider usage exists.
  return messages.findLast(
    (message) =>
      message.contextSummary !== undefined ||
      (message.info.role === "assistant" &&
        (message.info.summary
          ? Boolean(message.info.finish && !message.info.error)
          : hasContextUsage(message.info))),
  )
}

export function ContextProgress({
  used,
  limit,
  estimated = false,
  localBudget = false,
}: {
  used?: number
  limit: number
  estimated?: boolean
  localBudget?: boolean
}) {
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  const known = used !== undefined && limit > 0
  const percentage = known ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0
  const lines = Math.round(percentage / 2)
  const filled = Math.floor(lines / 5)
  const partial = lines % 5
  const ratio = known ? used / limit : 0
  const fill = grayscaleLevel(ratio >= 0.9 ? theme.error : ratio >= 0.7 ? theme.warning : theme.suggestion, 188)
  const empty = grayscaleLevel(theme.rate_limit_empty, 84)
  const partialFill = Math.round(empty + (fill - empty) * partial / 5)

  return (
    <Box flexShrink={0}>
      <Text color={`rgb(${fill},${fill},${fill})`}>
        <Text>{"▓".repeat(filled)}</Text>
        {partial > 0 ? <Text color={`rgb(${partialFill},${partialFill},${partialFill})`}>░</Text> : null}
        <Text color={`rgb(${empty},${empty},${empty})`}>{"░".repeat(10 - filled - Number(partial > 0))}</Text>
        <Text>
          {" "}
          {known ? `${estimated ? "~" : ""}${percentage}%` : "—"}
          {localBudget ? " local budget" : ""}
        </Text>
      </Text>
    </Box>
  )
}

function grayscaleLevel(color: string, fallback: number) {
  const rgb = color.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/)
  if (!rgb) return fallback
  return Math.round(Number(rgb[1]) * 0.2126 + Number(rgb[2]) * 0.7152 + Number(rgb[3]) * 0.0722)
}
