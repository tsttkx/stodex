import React from "react"
import { Box, Text, useTerminalFocus } from "@anthropic/ink"
import { useAnimationFrame } from "@anthropic/ink"

const BLINK_INTERVAL_MS = 600
const BLACK_CIRCLE = process.platform === "darwin" ? "⏺" : "●"

/** Claude Code's synchronized tool-use indicator. All visible tool rows share
 * the same animation clock and stop animating when the terminal is unfocused. */
export function ToolUseLoader({
  isError,
  isUnresolved,
  shouldAnimate,
}: {
  isError: boolean
  isUnresolved: boolean
  shouldAnimate: boolean
}) {
  const focused = useTerminalFocus()
  const [ref, time] = useAnimationFrame(shouldAnimate && focused ? BLINK_INTERVAL_MS : null)
  const isBlinking = !shouldAnimate || !focused || Math.floor(time / BLINK_INTERVAL_MS) % 2 === 0
  const color = isUnresolved ? undefined : isError ? "error" : "success"
  return (
    <Box ref={ref} minWidth={2}>
      <Text color={color} dimColor={isUnresolved}>
        {!shouldAnimate || isBlinking || isError || !isUnresolved ? BLACK_CIRCLE : " "}
      </Text>
    </Box>
  )
}
