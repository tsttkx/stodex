import { Box, Text, type TextProps } from "@anthropic/ink"
import React from "react"

const BLACK_CIRCLE = "●"

type Props = {
  addMargin: boolean
  summary: string
  status: string
}

function getStatusColor(status: string): TextProps["color"] {
  switch (status) {
    case "completed":
      return "success"
    case "failed":
      return "error"
    case "killed":
      return "warning"
    default:
      return "text"
  }
}

export function UserAgentNotificationMessage({ addMargin, summary, status }: Props): React.ReactNode {
  const color = getStatusColor(status)

  return (
    <Box marginTop={addMargin ? 1 : 0}>
      <Text>
        <Text color={color}>{BLACK_CIRCLE}</Text> {summary}
      </Text>
    </Box>
  )
}
