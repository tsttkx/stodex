import { Box, Text } from "@anthropic/ink"
import React from "react"

export function UserBashOutputMessage({ text, exitCode, interrupted }: { text: string; exitCode?: unknown; interrupted?: boolean }) {
  if (!text && exitCode === undefined && !interrupted) return null
  const failed = interrupted || (typeof exitCode === "number" && exitCode !== 0)
  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2}>
      {text ? <Text dimColor={!failed} color={failed ? "error" : undefined}>{text}</Text> : null}
      {interrupted ? <Text color="warning">Interrupted</Text> : null}
      {exitCode !== undefined ? <Text dimColor color={failed ? "error" : "success"}>exit code {String(exitCode)}</Text> : null}
    </Box>
  )
}
