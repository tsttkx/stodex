import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserImageMessage({ filename }: { filename?: string }) {
  return <Box marginTop={1}><Text>[Image{filename ? `: ${filename}` : ""}]</Text></Box>
}
