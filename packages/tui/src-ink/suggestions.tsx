import { Box, Text, stringWidth, useTerminalSize } from "@anthropic/ink"
import React from "react"
import { truncatePathMiddle, truncateToWidth } from "./ccb/truncate"

export type SuggestionItem = {
  id: string
  displayText: string
  description?: string
  tag?: string
  kind: "command" | "file"
  value: string
}

export function PromptInputFooterSuggestions({
  suggestions,
  selectedSuggestion,
  maxColumnWidth,
}: {
  suggestions: SuggestionItem[]
  selectedSuggestion: number
  maxColumnWidth?: number
}) {
  const { columns, rows } = useTerminalSize()
  const count = Math.min(6, Math.max(1, rows - 3))
  const start = Math.max(0, Math.min(selectedSuggestion - Math.floor(count / 2), suggestions.length - count))
  const width = Math.min(maxColumnWidth ?? 0, Math.floor(columns * 0.4))

  return (
    <Box flexDirection="column" justifyContent="flex-end">
      {suggestions.slice(start, start + count).map((item) => {
        const selected = item.id === suggestions[selectedSuggestion]?.id
        if (item.kind !== "command") {
          const label = truncatePathMiddle(item.displayText, Math.max(4, columns - Math.min(24, stringWidth(item.description ?? "")) - 8))
          const description = item.description
            ? ` – ${truncateToWidth(item.description.replace(/\s+/g, " "), Math.max(0, columns - stringWidth(label) - 8))}`
            : ""
          return <Text key={item.id} color={selected ? "suggestion" : undefined} dimColor={!selected} wrap="truncate">+ {label}{description}</Text>
        }

        const labelWidth = Math.max(stringWidth(item.displayText) + 2, width)
        const label = truncateToWidth(item.displayText, labelWidth - 1)
        return (
          <Text key={item.id} wrap="truncate">
            <Text color={selected ? "suggestion" : undefined} dimColor={!selected}>{label + " ".repeat(Math.max(1, labelWidth - stringWidth(label)))}</Text>
            {item.tag ? <Text dimColor>[{item.tag}] </Text> : null}
            <Text color={selected ? "suggestion" : undefined} dimColor={!selected}>{truncateToWidth(item.description ?? "", Math.max(0, columns - labelWidth - 4))}</Text>
          </Text>
        )
      })}
    </Box>
  )
}
