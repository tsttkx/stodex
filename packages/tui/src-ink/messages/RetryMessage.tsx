import { Box, Text } from "@anthropic/ink"
import React from "react"

export function RetryMessage({ attempt }: { attempt: number }) {
  return <Box marginTop={1}><Text color="warning">Retry {attempt}</Text></Box>
}
