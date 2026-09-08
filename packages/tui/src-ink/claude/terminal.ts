import { stringWidth } from "@anthropic/ink"
import chalk from "chalk"
import sliceAnsi from "./sliceAnsi"

const MAX_LINES_TO_SHOW = 3
const PADDING_TO_PREVENT_OVERFLOW = 10

function wrapText(text: string, wrapWidth: number) {
  const wrappedLines: string[] = []
  for (const line of text.split("\n")) {
    const visibleWidth = stringWidth(line)
    if (visibleWidth <= wrapWidth) {
      wrappedLines.push(line.trimEnd())
      continue
    }
    let position = 0
    while (position < visibleWidth) {
      wrappedLines.push(sliceAnsi(line, position, position + wrapWidth).trimEnd())
      position += wrapWidth
    }
  }
  const remainingLines = wrappedLines.length - MAX_LINES_TO_SHOW
  if (remainingLines === 1) {
    return { aboveTheFold: wrappedLines.slice(0, MAX_LINES_TO_SHOW + 1).join("\n").trimEnd(), remainingLines: 0 }
  }
  return { aboveTheFold: wrappedLines.slice(0, MAX_LINES_TO_SHOW).join("\n").trimEnd(), remainingLines: Math.max(0, remainingLines) }
}

export function renderTruncatedContent(content: string, terminalWidth: number, suppressExpandHint = false) {
  const trimmedContent = content.trimEnd()
  if (!trimmedContent) return ""
  const wrapWidth = Math.max(terminalWidth - PADDING_TO_PREVENT_OVERFLOW, 10)
  const maxChars = MAX_LINES_TO_SHOW * wrapWidth * 4
  const preTruncated = trimmedContent.length > maxChars
  const wrapped = wrapText(preTruncated ? trimmedContent.slice(0, maxChars) : trimmedContent, wrapWidth)
  const remaining = preTruncated
    ? Math.max(wrapped.remainingLines, Math.ceil(trimmedContent.length / wrapWidth) - MAX_LINES_TO_SHOW)
    : wrapped.remainingLines
  const hint = suppressExpandHint ? "" : " (ctrl+o to expand)"
  return [wrapped.aboveTheFold, remaining > 0 ? chalk.dim("… +" + remaining + " lines" + hint) : ""]
    .filter(Boolean)
    .join("\n")
}
