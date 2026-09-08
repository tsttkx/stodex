import * as React from "react"
import { Box, getTheme, Text, useTheme } from "@anthropic/ink"
import type { RGBColor } from "@anthropic/ink"

type Theme = ReturnType<typeof getTheme>
const characters = process.env.TERM === "xterm-ghostty"
  ? ["·", "✢", "✳", "✶", "✻", "*"]
  : process.platform === "darwin"
    ? ["·", "✢", "✳", "✶", "✻", "✽"]
    : ["·", "✢", "*", "✶", "✻", "✽"]
const frames = [...characters, ...[...characters].reverse()]
const REDUCED_MOTION_DOT = "●"
const REDUCED_MOTION_CYCLE_MS = 2_000
const ERROR_RED = { r: 171, g: 43, b: 63 }

export function SpinnerGlyph({
  frame,
  messageColor,
  stalledIntensity = 0,
  reducedMotion = false,
  time = 0,
}: {
  frame: number
  messageColor: keyof Theme
  stalledIntensity?: number
  reducedMotion?: boolean
  time?: number
}): React.ReactNode {
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  if (reducedMotion) {
    const dim = Math.floor(time / (REDUCED_MOTION_CYCLE_MS / 2)) % 2 === 1
    return <Box flexWrap="wrap" height={1} width={2}><Text color={messageColor} dimColor={dim}>{REDUCED_MOTION_DOT}</Text></Box>
  }
  const spinnerChar = frames[frame % frames.length]
  if (stalledIntensity > 0) {
    const base = parseRGB(theme[messageColor])
    if (base) {
      const color = interpolate(base, ERROR_RED, stalledIntensity)
      return <Box flexWrap="wrap" height={1} width={2}><Text color={`rgb(${color.r},${color.g},${color.b})` as RGBColor}>{spinnerChar}</Text></Box>
    }
    return <Box flexWrap="wrap" height={1} width={2}><Text color={stalledIntensity > 0.5 ? "error" : messageColor}>{spinnerChar}</Text></Box>
  }
  return <Box flexWrap="wrap" height={1} width={2}><Text color={messageColor}>{spinnerChar}</Text></Box>
}

function parseRGB(value: string) {
  const match = value.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/)
  return match ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) } : undefined
}

function interpolate(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }, t: number) {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  }
}
