import { Box, Text, useTerminalFocus } from "@anthropic/ink"
import React from "react"
import { firstGrapheme } from "./claude/intl"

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
  const cursor = firstGrapheme(query.slice(offset))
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
                <Text inverse>{cursor || " "}</Text>
                {cursor ? <Text>{query.slice(offset + cursor.length)}</Text> : null}
              </>
            ) : (
              <Text>{query}</Text>
            )
          ) : isTerminalFocused ? (
            <>
              <Text inverse>{firstGrapheme(placeholder)}</Text>
              <Text dimColor>{placeholder.slice(firstGrapheme(placeholder).length)}</Text>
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
