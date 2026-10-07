import type { Part } from "@stodex-ai/sdk/v2"
import { TimelineRow } from "./timeline-row"

export function webProcessRows(rows: TimelineRow.TimelineRow[], parts: { part: Part }[]) {
  // Keep the final answer visible; prior narration belongs to CodeBuddy's process steps.
  const answer = parts.findLast((ref) => ref.part.type === "text" && !isWebMemoryNotification(ref.part))?.part.id
  const ids = new Set(
    parts
      .filter(
        (ref) =>
          ref.part.type === "reasoning" ||
          ref.part.type === "tool" ||
          (ref.part.type === "text" && ref.part.id !== answer && !isWebMemoryNotification(ref.part)),
      )
      .map((ref) => ref.part.id),
  )
  const result: TimelineRow.TimelineRow[] = []
  let pending:
    | { userMessageID: string; groups: TimelineRow.Process["groups"]; previousAssistantPart: boolean }
    | undefined
  const flush = () => {
    if (!pending) return
    result.push(new TimelineRow.Process(pending))
    pending = undefined
  }
  rows.forEach((row) => {
    if (row._tag !== "AssistantPart" || (row.group.type === "part" && !ids.has(row.group.ref.partID))) {
      flush()
      result.push(row)
      return
    }
    pending ??= { userMessageID: row.userMessageID, groups: [], previousAssistantPart: row.previousAssistantPart }
    pending.groups.push(row.group)
  })
  flush()
  return result
}

export function isWebMemoryNotification(part: Part) {
  if (part.type !== "text" || part.synthetic !== true) return false
  const metadata = part.metadata
  // These durable sidechain notices arrive after the answer; they are not a
  // replacement answer or intermediate model narration.
  return (
    metadata?.modelVisible === false &&
    (metadata.memorySavedVerb === "Saved" || metadata.memorySavedVerb === "Improved") &&
    Array.isArray(metadata.memorySavedPaths) &&
    metadata.memorySavedPaths.length > 0 &&
    metadata.memorySavedPaths.every((path: unknown) => typeof path === "string" && path.length > 0)
  )
}
