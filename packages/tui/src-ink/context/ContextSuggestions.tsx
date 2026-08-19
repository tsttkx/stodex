import { Box, StatusIcon, Text } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import { formatTokens } from "./format"
import type { ContextSuggestion } from "./suggestions"

export function ContextSuggestions({ suggestions }: { suggestions: ContextSuggestion[] }): React.ReactNode {
  if (suggestions.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Suggestions</Text>
      {suggestions.map((suggestion, index) => (
        <Box key={index} flexDirection="column" marginTop={index === 0 ? 0 : 1}>
          <Box>
            <StatusIcon status={suggestion.severity} withSpace />
            <Text bold>{suggestion.title}</Text>
            {suggestion.savingsTokens ? (
              <Text dimColor> {figures.arrowRight} save ~{formatTokens(suggestion.savingsTokens)}</Text>
            ) : null}
          </Box>
          <Box marginLeft={2}>
            <Text dimColor>{suggestion.detail}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}
