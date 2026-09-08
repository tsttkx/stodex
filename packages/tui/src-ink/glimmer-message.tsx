import * as React from "react"
import { getTheme, Text, stringWidth, useTheme } from "@anthropic/ink"
import type { RGBColor } from "@anthropic/ink"
import { getGraphemeSegmenter } from "./claude/intl"
import type { SpinnerMode } from "./state"

type Theme = ReturnType<typeof getTheme>
const ERROR_RED = { r: 171, g: 43, b: 63 }

export function GlimmerMessage({
  message,
  mode,
  messageColor,
  glimmerIndex,
  flashOpacity,
  shimmerColor,
  stalledIntensity = 0,
}: {
  message: string
  mode: SpinnerMode
  messageColor: keyof Theme
  glimmerIndex: number
  flashOpacity: number
  shimmerColor: keyof Theme
  stalledIntensity?: number
}): React.ReactNode {
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  const { segments, messageWidth } = React.useMemo(() => {
    const segments: Array<{ segment: string; width: number }> = []
    for (const { segment } of getGraphemeSegmenter().segment(message)) {
      segments.push({ segment, width: stringWidth(segment) })
    }
    return { segments, messageWidth: stringWidth(message) }
  }, [message])
  if (!message) return null
  if (stalledIntensity > 0) {
    const base = parseRGB(theme[messageColor])
    if (base) {
      const color = interpolate(base, ERROR_RED, stalledIntensity)
      const value = `rgb(${color.r},${color.g},${color.b})`
      return <><Text color={value as RGBColor}>{message}</Text><Text color={value as RGBColor}> </Text></>
    }
    const color = stalledIntensity > 0.5 ? "error" : messageColor
    return <><Text color={color}>{message}</Text><Text color={color}> </Text></>
  }
  if (mode === "tool-use") {
    const base = parseRGB(theme[messageColor])
    const shimmer = parseRGB(theme[shimmerColor])
    if (base && shimmer) {
      const color = interpolate(base, shimmer, flashOpacity)
      return <><Text color={`rgb(${color.r},${color.g},${color.b})` as RGBColor}>{message}</Text><Text color={messageColor}> </Text></>
    }
    const color = flashOpacity > 0.5 ? shimmerColor : messageColor
    return <><Text color={color}>{message}</Text><Text color={messageColor}> </Text></>
  }
  const shimmerStart = glimmerIndex - 1
  const shimmerEnd = glimmerIndex + 1
  if (shimmerStart >= messageWidth || shimmerEnd < 0) {
    return <><Text color={messageColor}>{message}</Text><Text color={messageColor}> </Text></>
  }
  const start = Math.max(0, shimmerStart)
  let position = 0
  let before = ""
  let shimmer = ""
  let after = ""
  for (const part of segments) {
    if (position + part.width <= start) before += part.segment
    else if (position > shimmerEnd) after += part.segment
    else shimmer += part.segment
    position += part.width
  }
  return <>
    {before ? <Text color={messageColor}>{before}</Text> : null}
    <Text color={shimmerColor}>{shimmer}</Text>
    {after ? <Text color={messageColor}>{after}</Text> : null}
    <Text color={messageColor}> </Text>
  </>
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
