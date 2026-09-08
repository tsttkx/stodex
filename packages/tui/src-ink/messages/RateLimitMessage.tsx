import { Text } from "@anthropic/ink"
import React from "react"

export function RateLimitMessage({ text }: { text: string; onOpenRateLimitOptions?: () => void }) {
  return <Text color="warning">{text}</Text>
}
