import type { Part } from "@stodex-ai/sdk/v2"
import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import { TimelineRow } from "./timeline-row"

// Restored files and skills are provider context, not another answer.
// Match their durable metadata; ordinary messages quoting this text stay visible.
export function isWebCompactionContext(part: Part) {
  return (
    part.type === "text" &&
    part.synthetic === true &&
    (part.metadata?.compactionAttachment !== undefined || part.metadata?.compactionAttachmentPart !== undefined)
  )
}

export function webAssistantRowKeys(
  rows: TimelineRow.TimelineRow[],
  isNotification: (userMessageID: string) => boolean,
) {
  const result = new Map<string, string>()
  const seen = new Set<string>()
  let turn: string | undefined
  rows.forEach((row) => {
    if (row._tag === "UserMessage") {
      // Automated task notices remain visible, but do not start another human
      // request. Keep their follow-up model steps under the same main identity.
      if (!turn || !isNotification(row.userMessageID)) turn = row.userMessageID
      return
    }
    if (row._tag === "TurnGap" || row._tag === "CommentStrip" || row._tag === "TurnDivider") return
    const owner = turn ?? row.userMessageID
    if (seen.has(owner)) return
    seen.add(owner)
    result.set(row.userMessageID, TimelineRow.key(row))
  })
  return result
}

export function webProcessRows(rows: TimelineRow.TimelineRow[], parts: { part: Part }[]) {
  const permissions = parts.flatMap(({ part }) => {
    if (part.type !== "text" || !part.synthetic || part.metadata?.modelVisible !== false) return []
    const event = part.metadata.workflowInteraction
    if (
      !event ||
      typeof event !== "object" ||
      !("kind" in event) ||
      event.kind !== "permission" ||
      !("requestID" in event) ||
      typeof event.requestID !== "string" ||
      !("event" in event)
    )
      return []
    return [{ key: partTextKey(part), id: event.requestID, event: event.event }]
  })
  const answered = new Set(permissions.filter((item) => item.event === "answered").map((item) => item.id))
  const obsolete = new Set(
    permissions.filter((item) => item.event === "requested" && answered.has(item.id)).map((item) => item.key),
  )
  // Narration stays in chronological order. Only reasoning and tool details
  // belong behind a disclosure, including while another provider turn streams.
  const ids = new Set(
    parts
      .filter((ref) => ref.part.type === "reasoning" || ref.part.type === "tool")
      .map((ref) => partTextKey(ref.part)),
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
    if (
      row._tag === "AssistantPart" &&
      row.group.type === "part" &&
      obsolete.has(partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID }))
    )
      return
    if (
      row._tag !== "AssistantPart" ||
      (row.group.type === "part" &&
        !ids.has(partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID })))
    ) {
      flush()
      // The final process header already reports this turn's current activity.
      // Keep the standalone indicator for an empty turn or after narration.
      const previous = result.at(-1)
      if (row._tag === "Thinking" && previous?._tag === "Process" && previous.userMessageID === row.userMessageID) return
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
