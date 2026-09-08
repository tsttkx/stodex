import React, { useMemo } from "react"
import { Ansi, Box, stringWidth, Text, useTerminalSize, useTheme } from "@anthropic/ink"
import { applyMarkdown } from "../claude/markdown"
import type { CliHighlight } from "../claude/cliHighlight"
import { getCliHighlightPromise } from "../claude/cliHighlight"
import sliceAnsi from "../claude/sliceAnsi"

const BOX = { topLeft: "┌", topRight: "┐", bottomLeft: "└", bottomRight: "┘", horizontal: "─", vertical: "│", teeLeft: "├", teeRight: "┤" }

export function PreviewBox({ content, maxLines = 20, minHeight = 0, minWidth = 40, maxWidth }: { content: string; maxLines?: number; minHeight?: number; minWidth?: number; maxWidth?: number }) {
  const [theme] = useTheme()
  const { columns } = useTerminalSize()
  const highlight = getCliHighlightPromise() as Promise<CliHighlight | null>
  const [resolvedHighlight, setResolvedHighlight] = React.useState<CliHighlight | null>(null)
  React.useEffect(() => { void highlight.then(setResolvedHighlight) }, [highlight])
  const rendered = useMemo(() => applyMarkdown(content, theme, resolvedHighlight), [content, resolvedHighlight, theme])
  const source = rendered.split("\n")
  const truncated = source.length > maxLines
  const shown = truncated ? source.slice(0, maxLines) : source
  const padding = Math.max(0, Math.min(minHeight, maxLines) - shown.length - (truncated ? 1 : 0))
  const lines = padding > 0 ? [...shown, ...Array<string>(padding).fill("")] : shown
  const width = Math.min(Math.max(minWidth, ...lines.map((line) => stringWidth(line))) + 4, maxWidth ?? columns - 4)
  const inner = width - 4
  const top = `${BOX.topLeft}${BOX.horizontal.repeat(Math.max(0, width - 2))}${BOX.topRight}`
  const bottom = `${BOX.bottomLeft}${BOX.horizontal.repeat(Math.max(0, width - 2))}${BOX.bottomRight}`
  const hidden = source.length - maxLines
  const notice = sliceAnsi(`─── ✂ ─── ${hidden} lines hidden `, 0, Math.max(0, width - 2))
  const truncation = truncated ? `${BOX.teeLeft}${notice}${BOX.horizontal.repeat(Math.max(0, width - 2 - stringWidth(notice)))}${BOX.teeRight}` : null
  return <Box flexDirection="column">
    <Text dimColor>{top}</Text>
    {lines.map((line, index) => {
      const display = stringWidth(line) > inner ? sliceAnsi(line, 0, inner) : line
      return <Box key={index}><Text dimColor>{BOX.vertical} </Text><Ansi>{display}</Ansi><Text dimColor>{" ".repeat(Math.max(0, inner - stringWidth(display)))} {BOX.vertical}</Text></Box>
    })}
    {truncation && <Text color="warning">{truncation}</Text>}
    <Text dimColor>{bottom}</Text>
  </Box>
}
