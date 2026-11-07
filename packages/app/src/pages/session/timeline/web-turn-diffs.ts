import type { Part, SnapshotFileDiff } from "@stodex-ai/sdk/v2"
import { formatPatch, structuredPatch } from "diff"

export type WebTurnDiff = SnapshotFileDiff & { file: string; edits?: WebTurnDiff[] }

export function webTurnDiffs(parts: Part[]) {
  const files: WebTurnDiff[] = []
  parts.forEach((part) => {
    if (
      part.type !== "tool" ||
      part.state.status !== "completed" ||
      !["edit", "write", "apply_patch"].includes(part.tool)
    )
      return
    const metadata = part.state.metadata
    // Native Write persists the two revisions rather than a files[] patch.
    // Use the recorded revisions: the file on disk may have changed since.
    if (part.tool === "write" && !metadata.filediff && !Array.isArray(metadata.files)) {
      const file = metadata.resource ?? metadata.filePath
      const before = metadata.originalFile
      const after = metadata.content
      if (typeof file !== "string" || typeof after !== "string" || (before !== null && typeof before !== "string"))
        return
      const diff = structuredPatch(file, file, before ?? "", after)
      if (!diff.hunks.length && metadata.type !== "create") return
      let additions = 0
      let deletions = 0
      for (const hunk of diff.hunks) {
        for (const line of hunk.lines) {
          if (line.startsWith("+")) additions++
          if (line.startsWith("-")) deletions++
        }
      }
      files.push({
        file,
        patch: formatPatch(diff),
        additions,
        deletions,
        status: metadata.type === "create" ? "added" : "modified",
      })
      return
    }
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
      files.push({ file, patch, additions: record.additions, deletions: record.deletions })
    })
  })
  return mergeWebDiffs(files)
}

export function mergeWebDiffs(diffs: (SnapshotFileDiff & { edits?: WebTurnDiff[] })[]) {
  const files = new Map<string, WebTurnDiff>()
  for (const diff of diffs) {
    if (!diff.file) continue
    const edit = { ...diff, file: diff.file }
    const previous = files.get(edit.file)
    // Keep individual patches: subsequent edits apply to different file revisions.
    files.set(
      edit.file,
      previous
        ? {
            file: edit.file,
            additions: previous.additions + edit.additions,
            deletions: previous.deletions + edit.deletions,
            patch: "",
            edits: [...(previous.edits ?? [previous]), ...(edit.edits ?? [edit])],
          }
        : edit,
    )
  }
  return [...files.values()]
}
