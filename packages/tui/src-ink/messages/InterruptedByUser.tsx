import { Text } from "@anthropic/ink"
import React from "react"

/** Claude Code's compact interruption affordance, reused for V2 abort markers. */
export function InterruptedByUser() {
  return (
    <>
      <Text dimColor>Interrupted </Text>
      <Text dimColor>· What should Claude do instead?</Text>
    </>
  )
}

export function isInterruptedMessage(text: string) {
  return text === "Provider turn interrupted" ||
    text === "Tool execution interrupted" ||
    text === "[Tool use interrupted]" ||
    text.startsWith("[Request interrupted by user")
}
