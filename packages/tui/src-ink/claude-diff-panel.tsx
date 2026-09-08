import { Box, Dialog, Text, useInput, useTerminalSize } from "@anthropic/ink"
import type { SnapshotFileDiff } from "@opencode-ai/sdk/v2"
import { useEffect, useMemo, useState } from "react"
import { parsePatch } from "diff"
import { StructuredDiff } from "./structured-diff"

export function ClaudeDiffPanel({ files, onDone }: { files: SnapshotFileDiff[]; onDone: () => void }) {
  const [detail, setDetail] = useState<number>()
  const [selected, setSelected] = useState(0)
  const { columns } = useTerminalSize()
  const normalized = useMemo(() => normalizeDiffFiles(files), [files])
  useEffect(() => setSelected((current) => Math.min(current, Math.max(0, normalized.length - 1))), [normalized.length])

  useInput((input, key) => {
    if (key.escape || key.leftArrow) {
      if (detail === undefined) onDone()
      else setDetail(undefined)
      return
    }
    if (detail !== undefined) return
    if (key.upArrow || key.downArrow) {
      setSelected((current) => key.upArrow ? Math.max(0, current - 1) : Math.min(Math.max(0, normalized.length - 1), current + 1))
      return
    }
    if (key.return && normalized[selected]) setDetail(selected)
  })

  if (detail !== undefined && normalized[detail]) {
    const file = normalized[detail]
    return (
      <Dialog title={file.file ?? "Diff"} subtitle={`${file.additions} additions · ${file.deletions} deletions`} onCancel={() => setDetail(undefined)} hideInputGuide>
        <Box flexDirection="column">
          {file.hunks.length === 0 ? <Text dimColor>No diff details available</Text> : file.hunks.map((hunk, index) => (
            <StructuredDiff key={`${file.file}-${index}`} patch={hunk} dim={false} filePath={file.file ?? ""} firstLine={null} width={Math.max(1, columns - 6)} />
          ))}
          <Text dimColor>← back · Esc close</Text>
        </Box>
      </Dialog>
    )
  }

  const additions = normalized.reduce((total, file) => total + file.additions, 0)
  const deletions = normalized.reduce((total, file) => total + file.deletions, 0)
  return (
    <Dialog title="Uncommitted changes" subtitle={`${normalized.length} ${normalized.length === 1 ? "file" : "files"} changed · +${additions} -${deletions}`} onCancel={onDone} hideInputGuide>
      <Box flexDirection="column">
        {normalized.length === 0 ? <Text dimColor>Working tree is clean</Text> : normalized.map((file, index) => (
          <Text key={`${file.file}-${index}`} color={index === selected ? "suggestion" : undefined}>
            {index === selected ? "❯ " : "  "}{file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"} {file.file ?? "(unknown file)"} <Text dimColor>+{file.additions} -{file.deletions}</Text>
          </Text>
        ))}
        <Text dimColor>↑/↓ select · Enter view · Esc close</Text>
      </Box>
    </Dialog>
  )
}

export function normalizeDiffFiles(files: readonly SnapshotFileDiff[]) {
  return files.toSorted((left, right) => (left.file ?? "").localeCompare(right.file ?? "")).map((file) => ({
    ...file,
    hunks: parseHunks(file.patch),
  }))
}

function parseHunks(patch: string | undefined) {
  if (!patch) return []
  try {
    return parsePatch(patch)[0]?.hunks ?? []
  } catch {
    return []
  }
}
