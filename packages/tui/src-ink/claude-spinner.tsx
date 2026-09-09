import { Box, Text, useAnimationFrame } from "@anthropic/ink"
import React from "react"

const spinnerCharacters =
  process.env.TERM === "xterm-ghostty"
    ? ["·", "✢", "✳", "✶", "✻", "*"]
    : process.platform === "darwin"
      ? ["·", "✢", "✳", "✶", "✻", "✽"]
      : ["·", "✢", "*", "✶", "✻", "✽"]
const spinnerFrames = [...spinnerCharacters, ...[...spinnerCharacters].reverse()]

export function ClaudeSpinner() {
  const [ref, time] = useAnimationFrame(120)
  return (
    <Box ref={ref} flexWrap="wrap" height={1} width={2}>
      <Text color="text">{spinnerFrames[Math.floor(time / 120) % spinnerFrames.length]}</Text>
    </Box>
  )
}
