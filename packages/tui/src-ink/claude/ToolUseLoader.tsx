import React from "react"
import { Box, Text } from "@anthropic/ink"
import { useBlink } from "../../src-claude/hooks/useBlink"

const BLACK_CIRCLE = process.platform === "darwin" ? "⏺" : "●"

export function ToolUseLoader({
  isError,
  isUnresolved,
  shouldAnimate,
}: {
  isError: boolean
  isUnresolved: boolean
  shouldAnimate: boolean
}) {
  const [ref, visible] = useBlink(shouldAnimate && isUnresolved && !isError)
  const color = isUnresolved ? undefined : isError ? "error" : "success"
  return (
    <Box ref={ref} minWidth={2}>
      <Text color={color} dimColor={isUnresolved}>
        {visible ? BLACK_CIRCLE : " "}
      </Text>
    </Box>
  )
}
