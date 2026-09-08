import { Box, Text } from "@anthropic/ink"
import type { Theme } from "@anthropic/ink"
import React from "react"

export function PermissionRequestTitle({ title, subtitle, color = "permission" }: { title: string; subtitle?: React.ReactNode; color?: keyof Theme }) {
  return <Box flexDirection="column"><Text bold color={color}>{title}</Text>{subtitle === undefined ? null : typeof subtitle === "string" ? <Text dimColor>{subtitle}</Text> : subtitle}</Box>
}
