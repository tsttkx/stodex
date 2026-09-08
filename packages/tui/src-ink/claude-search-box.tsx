import { Box, Text, useTerminalFocus } from "@anthropic/ink"
import React from "react"

export function ClaudeSearchBox({
  query,
  placeholder = "Search…",
  isFocused,
  cursorOffset,
}: {
  query: string
  placeholder?: string
  isFocused: boolean
  cursorOffset?: number
}) {
  const isTerminalFocused = useTerminalFocus()
  const offset = cursorOffset ?? query.length
  return (
    <Box
      flexShrink={0}
      borderStyle="round"
      borderColor={isFocused ? "suggestion" : undefined}
      borderDimColor={!isFocused}
      paddingX={1}
    >
      <Text dimColor={!isFocused}>
        ⌕{" "}
        {isFocused ? (
          query ? (
            isTerminalFocused ? (
              <>
                <Text>{query.slice(0, offset)}</Text>
                <Text inverse>{offset < query.length ? query[offset] : " "}</Text>
                {offset < query.length ? <Text>{query.slice(offset + 1)}</Text> : null}
              </>
            ) : (
              <Text>{query}</Text>
            )
          ) : isTerminalFocused ? (
            <>
              <Text inverse>{placeholder.charAt(0)}</Text>
              <Text dimColor>{placeholder.slice(1)}</Text>
            </>
          ) : (
            <Text dimColor>{placeholder}</Text>
          )
        ) : query ? (
          <Text>{query}</Text>
        ) : (
          <Text>{placeholder}</Text>
        )}
      </Text>
    </Box>
  )
}
