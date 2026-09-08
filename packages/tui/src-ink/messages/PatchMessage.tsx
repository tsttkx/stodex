import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { Part } from "@opencode-ai/sdk/v2"

export function PatchMessage({ part }: { part: Extract<Part, { type: "patch" }> }) {
  return <Box marginTop={1}><Text dimColor>Patch applied{part.files.length > 0 ? ` · ${part.files.join(", ")}` : ""}</Text></Box>
}
