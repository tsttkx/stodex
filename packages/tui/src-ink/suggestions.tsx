import React from "react"
import {
  PromptInputFooterSuggestions as ClaudePromptInputFooterSuggestions,
} from "../src-claude/components/PromptInput/PromptInputFooterSuggestions"
import type {
  SuggestionItem as ClaudeSuggestionItem,
} from "../src-claude/components/PromptInput/PromptInputFooterSuggestions"

export type SuggestionItem = ClaudeSuggestionItem & {
  kind: "command" | "file" | "directory" | "agent" | "shell" | "mcp-resource"
  value: string
}

export function PromptInputFooterSuggestions({
  suggestions,
  selectedSuggestion,
  maxColumnWidth,
  overlay = false,
}: {
  suggestions: SuggestionItem[]
  selectedSuggestion: number
  maxColumnWidth?: number
  overlay?: boolean
}) {
  return (
    <ClaudePromptInputFooterSuggestions
      suggestions={suggestions}
      selectedSuggestion={selectedSuggestion}
      maxColumnWidth={maxColumnWidth}
      overlay={overlay}
    />
  )
}
