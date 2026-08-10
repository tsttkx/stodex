import { Box, NoSelect, Text, stringWidth } from "@anthropic/ink"
import React from "react"
import { truncateToWidth } from "./ccb/truncate"

type Patch = {
  oldStart: number
  newStart: number
  lines: string[]
}

export function StructuredDiff({
  patch,
  dim,
  filePath,
  width,
}: {
  patch: Patch
  dim: boolean
  filePath: string
  firstLine: string | null
  width: number
}) {
  const digits = String(Math.max(patch.oldStart, patch.newStart) + patch.lines.length).length
  let oldLine = patch.oldStart
  let newLine = patch.newStart

  return (
    <Box flexDirection="column" width={width}>
      <Text dimColor>{truncateToWidth(filePath, width)}</Text>
      {patch.lines.map((line, index) => {
        const kind = line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "context"
        const number = kind === "added" ? newLine++ : kind === "removed" ? oldLine++ : Math.max(oldLine++, newLine++)
        const marker = kind === "added" ? "+" : kind === "removed" ? "-" : " "
        const content = line.startsWith("+") || line.startsWith("-") ? line.slice(1) : line.startsWith(" ") ? line.slice(1) : line
        const color = kind === "added" ? "diffAdded" : kind === "removed" ? "diffRemoved" : undefined
        const gutter = `${marker} ${String(number).padStart(digits)} `
        return (
          <Box key={`${index}-${line}`} flexDirection="row" width={width}>
            <NoSelect fromLeftEdge><Text color={color} dimColor={dim}>{gutter}</Text></NoSelect>
            <Text color={color} dimColor={dim}>{truncateToWidth(content, Math.max(1, width - stringWidth(gutter)))}</Text>
          </Box>
        )
      })}
    </Box>
  )
}
