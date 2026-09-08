import { Ansi, Text } from "@anthropic/ink"
import React from "react"
import type { TextHighlight } from "./types"

export function HighlightedInput({ text }: { text: string; highlights: TextHighlight[] }) {
  return <Text><Ansi>{text}</Ansi></Text>
}
