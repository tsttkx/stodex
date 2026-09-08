import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { Part } from "@opencode-ai/sdk/v2"

export function StepBoundaryMessage({ part }: { part: Extract<Part, { type: "step-start" | "step-finish" }> }) {
  if (part.type === "step-start") {
    return <Box marginTop={1}><Text dimColor>Step started{part.snapshot ? ` · ${part.snapshot}` : ""}</Text></Box>
  }
  return <Box marginTop={1}><Text dimColor>Step finished · {part.reason}</Text></Box>
}
