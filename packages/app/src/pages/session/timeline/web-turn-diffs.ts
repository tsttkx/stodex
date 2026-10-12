import type { Part, SnapshotFileDiff } from "@stodex-ai/sdk/v2"

export type WebTurnDiff = SnapshotFileDiff & { file: string; edits?: WebTurnDiff[] }

export function webTurnDiffs(parts: Part[]) {
  const files = new Map<string, WebTurnDiff>()
  parts.forEach((part) => {
    if (
      part.type !== "tool" ||
      part.state.status !== "completed" ||
      !["edit", "write", "apply_patch"].includes(part.tool)
    )
      return
    const metadata = part.state.metadata
    const values: unknown[] = Array.isArray(metadata.files)
      ? metadata.files
      : metadata.filediff
        ? [metadata.filediff]
        : []
    values.forEach((value) => {
      if (!value || typeof value !== "object") return
      const record = value as Record<string, unknown>
      const file = record.movePath ?? record.file ?? record.relativePath ?? record.filePath
      const patch = record.patch ?? record.diff
      if (
        typeof file !== "string" ||
        typeof patch !== "string" ||
        typeof record.additions !== "number" ||
        typeof record.deletions !== "number"
      )
        return
      const diff: WebTurnDiff = { file, patch, additions: record.additions, deletions: record.deletions }
      const previous = files.get(file)
      // Keep each recorded edit intact. Concatenating patches for the same file
      // would incorrectly present a later edit as a diff against the original.
      files.set(
        file,
        previous
          ? {
              file,
              patch: "",
              additions: previous.additions + diff.additions,
              deletions: previous.deletions + diff.deletions,
              edits: [...(previous.edits ?? [previous]), diff],
            }
          : diff,
      )
    })
  })
  return [...files.values()]
}
