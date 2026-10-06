import type { Part } from "@stodex-ai/sdk/v2"
import { TimelineRow } from "./timeline-row"

export function webProcessRows(rows: TimelineRow.TimelineRow[], parts: { part: Part }[]) {
  // Keep the final answer visible; prior narration belongs to CodeBuddy's process steps.
  const answer = parts.findLast((ref) => ref.part.type === "text")?.part.id
  const ids = new Set(
    parts
      .filter(
        (ref) =>
          ref.part.type === "reasoning" ||
          ref.part.type === "tool" ||
          (ref.part.type === "text" && ref.part.id !== answer),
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
