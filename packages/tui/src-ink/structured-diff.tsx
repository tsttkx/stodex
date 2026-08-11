import { Box, NoSelect, RawAnsi, useTheme } from "@anthropic/ink"
import type { StructuredPatchHunk } from "diff"
import React, { memo } from "react"
import { ColorDiff } from "../src-ccb/_packages/color-diff-napi/src/index"
import sliceAnsi from "../src-ccb/utils/sliceAnsi"

type Props = {
  patch: StructuredPatchHunk
  dim: boolean
  filePath: string
  firstLine: string | null
  fileContent?: string
  width: number
}

type CachedRender = {
  lines: string[]
  gutterWidth: number
  gutters: string[] | null
  contents: string[] | null
}

const renderCache = new WeakMap<StructuredPatchHunk, Map<string, CachedRender>>()

function computeGutterWidth(patch: StructuredPatchHunk) {
  return Math.max(patch.oldStart + patch.oldLines - 1, patch.newStart + patch.newLines - 1, 1).toString().length + 3
}

function renderColorDiff(
  patch: StructuredPatchHunk,
  firstLine: string | null,
  filePath: string,
  fileContent: string | null,
  theme: string,
  width: number,
  dim: boolean,
) {
  const gutterWidth = computeGutterWidth(patch) < width ? computeGutterWidth(patch) : 0
  const key = `${theme}|${width}|${dim ? 1 : 0}|${gutterWidth}|${firstLine ?? ""}|${filePath}`
  const hit = renderCache.get(patch)?.get(key)
  if (hit) return hit

  const lines = new ColorDiff(patch, firstLine, filePath, fileContent).render(theme, width, dim) ?? []
  const entry = {
    lines,
    gutterWidth,
    gutters: gutterWidth > 0 ? lines.map((line) => sliceAnsi(line, 0, gutterWidth)) : null,
    contents: gutterWidth > 0 ? lines.map((line) => sliceAnsi(line, gutterWidth)) : null,
  }
  const values = renderCache.get(patch) ?? new Map<string, CachedRender>()
  if (values.size >= 4) values.clear()
  values.set(key, entry)
  renderCache.set(patch, values)
  return entry
}

export const StructuredDiff = memo(function StructuredDiff({
  patch,
  dim,
  filePath,
  firstLine,
  fileContent,
  width,
}: Props) {
  const [theme] = useTheme()
  const safeWidth = Math.max(1, Math.floor(width))
  const rendered = renderColorDiff(patch, firstLine, filePath, fileContent ?? null, theme, safeWidth, dim)

  if (rendered.gutterWidth > 0 && rendered.gutters && rendered.contents) {
    return (
      <Box flexDirection="row">
        <NoSelect fromLeftEdge>
          <RawAnsi lines={rendered.gutters} width={rendered.gutterWidth} />
        </NoSelect>
        <RawAnsi lines={rendered.contents} width={safeWidth - rendered.gutterWidth} />
      </Box>
    )
  }

  return (
    <Box>
      <RawAnsi lines={rendered.lines} width={safeWidth} />
    </Box>
  )
})
