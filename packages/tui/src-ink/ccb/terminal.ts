import { stringWidth } from "@anthropic/ink"
import chalk from "chalk"
import sliceAnsi from "../../src-ccb/utils/sliceAnsi"

// Copied from CCB src/utils/terminal.ts. Stodex does not load CCB's global
// keybinding/services graph, so the default shortcut label stays at this UI boundary.
const MAX_LINES_TO_SHOW = 3
const PADDING_TO_PREVENT_OVERFLOW = 10

function wrapText(text: string, wrapWidth: number) {
  const lines = text.split("\n")
  const wrappedLines: string[] = []
  for (const line of lines) {
    const visibleWidth = stringWidth(line)
    if (visibleWidth <= wrapWidth) {
      wrappedLines.push(line.trimEnd())
    } else {
      let position = 0
      while (position < visibleWidth) {
        const chunk = sliceAnsi(line, position, position + wrapWidth)
        wrappedLines.push(chunk.trimEnd())
        position += wrapWidth
      }
    }
  }
  const remainingLines = wrappedLines.length - MAX_LINES_TO_SHOW
  if (remainingLines === 1) {
    return {
      aboveTheFold: wrappedLines
        .slice(0, MAX_LINES_TO_SHOW + 1)
        .join("\n")
        .trimEnd(),
      remainingLines: 0,
    }
  }
  return {
    aboveTheFold: wrappedLines.slice(0, MAX_LINES_TO_SHOW).join("\n").trimEnd(),
    remainingLines: Math.max(0, remainingLines),
  }
}

export function renderTruncatedContent(content: string, terminalWidth: number, suppressExpandHint = false) {
  const trimmedContent = content.trimEnd()
  if (!trimmedContent) return ""
  const wrapWidth = Math.max(terminalWidth - PADDING_TO_PREVENT_OVERFLOW, 10)
  const maxChars = MAX_LINES_TO_SHOW * wrapWidth * 4
  const preTruncated = trimmedContent.length > maxChars
  const contentForWrapping = preTruncated ? trimmedContent.slice(0, maxChars) : trimmedContent
  const wrapped = wrapText(contentForWrapping, wrapWidth)
  const estimatedRemaining = preTruncated
    ? Math.max(wrapped.remainingLines, Math.ceil(trimmedContent.length / wrapWidth) - MAX_LINES_TO_SHOW)
    : wrapped.remainingLines
  return [
    wrapped.aboveTheFold,
    estimatedRemaining > 0
      ? chalk.dim(`… +${estimatedRemaining} lines${suppressExpandHint ? "" : " (ctrl+o to expand)"}`)
      : "",
  ]
    .filter(Boolean)
    .join("\n")
}
