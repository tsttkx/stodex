import { Box, Text } from "@anthropic/ink"
import React from "react"
import type { Part } from "@opencode-ai/sdk/v2"

export function SnapshotMessage({ part }: { part: Extract<Part, { type: "snapshot" }> }) {
  return <Box marginTop={1}><Text dimColor>Snapshot {part.snapshot}</Text></Box>
}
