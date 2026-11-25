import { formatPatch, type StructuredPatch } from "diff"

export type WriteRevision = { file: string; before: string; after: string; created: boolean }

export function summarizeWrite(revision: WriteRevision, patch: StructuredPatch) {
  if (!revision.created && !patch.hunks.length) return
  let additions = 0
  let deletions = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++
      if (line.startsWith("-")) deletions++
    }
  }
  const status = revision.created ? "added" as const : "modified" as const
  return { file: revision.file, patch: formatPatch(patch), additions, deletions, status }
}
