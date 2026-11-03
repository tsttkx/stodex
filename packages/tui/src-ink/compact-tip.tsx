import { Box, Text, useAnimationFrame } from "@anthropic/ink"
import React, { useMemo } from "react"
import { useSettings } from "../src-claude/stodex/ui-settings"

// Keep this list limited to commands registered by the Stodex host.
export const compactTips = [
  "Use /context to inspect context usage",
  "Use /permissions to manage tool permissions",
  "Use /resume to return to a previous session",
  "Use /help to see available commands",
] as const

export function CompactTip({ seed, rotate = false }: { seed: string; rotate?: boolean }) {
  const settings = useSettings()
  const [ref, time] = useAnimationFrame(rotate && settings.spinnerTipsEnabled ? 1_000 : null)
  const rotation = useMemo(() => ({
    startedAt: time,
    initial: Array.from(seed).reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 0) % compactTips.length,
  }), [seed, rotate, settings.spinnerTipsEnabled])
  if (!settings.spinnerTipsEnabled) return null
  const index = (rotation.initial + (rotate ? Math.floor(Math.max(0, time - rotation.startedAt) / 8_000) : 0)) % compactTips.length
  return <Box ref={ref}><Text dimColor>Tip: {compactTips[index]}</Text></Box>
}
