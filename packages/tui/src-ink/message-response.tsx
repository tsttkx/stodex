import { Box, NoSelect, Ratchet, Text } from "@anthropic/ink"
import React, { createContext, useContext } from "react"

const MessageResponseContext = createContext(false)

export function MessageResponse({ children, height }: { children: React.ReactNode; height?: number }) {
  if (useContext(MessageResponseContext)) return children
  const content = (
    <MessageResponseContext.Provider value>
      <Box flexDirection="row" height={height} overflowY="hidden">
        <NoSelect fromLeftEdge flexShrink={0}>
          <Text dimColor>{"  "}⎿ &nbsp;</Text>
        </NoSelect>
        <Box flexShrink={1} flexGrow={1}>{children}</Box>
      </Box>
    </MessageResponseContext.Provider>
  )
  if (height !== undefined) return content
  return <Ratchet lock="offscreen">{content}</Ratchet>
}
