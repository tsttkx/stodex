import { Box, getTheme, Text, useTheme } from "@anthropic/ink"
import type { RGBColor } from "@anthropic/ink"

export function ContextProgress({ used, limit }: { used: number; limit: number }) {
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  const percentage = limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0
  const lines = Math.round(percentage / 2)
  const filled = Math.floor(lines / 5)
  const partial = lines % 5
  const ratio = limit > 0 ? used / limit : 0
  const fillColor = ratio >= 0.9 ? "error" : ratio >= 0.7 ? "warning" : "suggestion"

  return (
    <Box flexShrink={0}>
      <Text>
        <Text color={fillColor}>{"▓".repeat(filled)}</Text>
        {partial > 0 ? (
          <Text color={blendThemeColor(theme.rate_limit_empty, theme[fillColor], partial / 5, fillColor)}>░</Text>
        ) : null}
        <Text color="rate_limit_empty">{"░".repeat(10 - filled - Number(partial > 0))}</Text>
        <Text color={fillColor}> {percentage}%</Text>
      </Text>
    </Box>
  )
}

function blendThemeColor(
  from: string,
  to: string,
  ratio: number,
  fallback: "suggestion" | "warning" | "error",
): RGBColor | typeof fallback {
  const start = from.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/)
  const end = to.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/)
  if (!start || !end) return fallback
  const mix = (index: number) => Math.round(Number(start[index]) + (Number(end[index]) - Number(start[index])) * ratio)
  return `rgb(${mix(1)},${mix(2)},${mix(3)})`
}
