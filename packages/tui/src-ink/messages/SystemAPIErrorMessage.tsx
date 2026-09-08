import { Text } from "@anthropic/ink"
import React from "react"

export function SystemAPIErrorMessage({ text }: { text: string }) {
  return <Text color="error">{text}</Text>
}
