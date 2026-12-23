import type { AssistantMessage, Part } from "@stodex-ai/sdk/v2"
import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import { TimelineRow } from "./timeline-row"
import { webAgentActivity } from "@/utils/web-activity"
import { webToolFiles } from "./web-tool-files"

export function webReplyFinished(reply: AssistantMessage | undefined) {
  return !!reply && (!!reply.error || (reply.time.completed !== undefined &&
    (reply.finish === "stop" || reply.finish === "steered" || reply.finish === "error" ||
      reply.finish === "content-filter" || reply.finish === "length")))
}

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

export function webProcessRows(
  rows: TimelineRow.TimelineRow[],
  parts: { part: Part }[],
  imageReads?: ReadonlySet<Part>,
) {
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
  const memory = webMemoryUpdate(parts.map(({ part }) => part))
  // The footer already occupies space during streaming. A late memory receipt
  // must not insert another line above the answer the user is reading.
  const inFooter = memory && rows.at(-1)?._tag === "Footer"
  // Remove relocated notices before grouping. Removing them afterwards leaves
  // two adjacent tool disclosures where there is no visible narration boundary.
  parts.forEach(({ part }) => {
    if (isWebMemoryNotification(part) && (inFooter || partTextKey(part) !== memory?.anchor)) obsolete.add(partTextKey(part))
    // Launch approval has its own dock; the canvas entry reports progress and
    // completion. Only a failed invocation needs a separate transcript row.
    if (part.type === "tool" && part.tool === "canvas_workflow_run" && part.state.status !== "error") obsolete.add(partTextKey(part))
  })
  // Narration stays in chronological order. Only reasoning and tool details
  // belong behind a disclosure, including while another provider turn streams.
  const ids = new Set(
    parts
      .filter((ref) => ref.part.type === "reasoning" || ref.part.type === "tool")
      .map((ref) => partTextKey(ref.part)),
  )
  const result: TimelineRow.TimelineRow[] = []
  const agents = new Set(parts.filter(({ part }) => webAgentActivity(part)).map(({ part }) => partTextKey(part)))
  const launches = new Set(parts.filter(({ part }) => part.type === "tool" && part.tool === "canvas_workflow_run").map(({ part }) => partTextKey(part)))
  const images = new Set(Array.from(imageReads ?? [], (part) => partTextKey(part)))
  let pending:
    | { userMessageID: string; groups: TimelineRow.Process["groups"]; previousAssistantPart: boolean; images?: boolean }
    | undefined
  const flush = () => {
    if (!pending) return
    result.push(new TimelineRow.Process(pending))
    pending = undefined
  }
  rows.forEach((row) => {
    const key = row._tag === "AssistantPart" && row.group.type === "part"
      ? partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID })
      : undefined
    if (key !== undefined && obsolete.has(key)) return
    if (
      row._tag !== "AssistantPart" ||
      (key !== undefined && !ids.has(key))
    ) {
      flush()
      const previous = result.at(-1)
      if (row._tag === "Thinking" && previous?._tag === "Process" && previous.userMessageID === row.userMessageID) {
        const first = previous.groups[0]
        const firstKey = first?.type === "part" ? partTextKey({ messageID: first.ref.messageID, id: first.ref.partID }) : undefined
        const single =
          firstKey && previous.groups.length === 1 ? parts.find(({ part }) => partTextKey(part) === firstKey)?.part : undefined
        if (single?.type === "tool" && single.tool === "canvas_workflow_run") {
          result.push(row)
          return
        }
        // Image, agent and changed-file rows report the completed action. Only the
        // ordinary process header can take over the live thinking/reading label.
        if (!previous.images && !(firstKey && agents.has(firstKey)) && !(single?.type === "tool" && webToolFiles(single).length))
          return
      }
      if (inFooter && row._tag === "Footer") {
        result.push(new TimelineRow.Footer({ ...row, memoryPaths: memory.paths }))
        return
      }
      if (!inFooter && row._tag === "AssistantPart" && memory && key === memory.anchor) {
        result.push(new TimelineRow.AssistantPart({ ...row, memoryPaths: memory.paths }))
        return
      }
      result.push(row)
      return
    }
    // Keep a rejected or failed launch individually expandable.
    if (row.group.type === "part" && launches.has(partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID }))) {
      flush()
      result.push(new TimelineRow.Process({ userMessageID: row.userMessageID, groups: [row.group], previousAssistantPart: row.previousAssistantPart }))
      return
    }
    // Keep consecutive agent events together, distinct from ordinary tool batches.
    const first = pending?.groups[0]
    const agent =
      row.group.type === "part" &&
      agents.has(partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID }))
    const previousAgent =
      first?.type === "part" && agents.has(partTextKey({ messageID: first.ref.messageID, id: first.ref.partID }))
    const image =
      row.group.type === "part" &&
      images.has(partTextKey({ messageID: row.group.ref.messageID, id: row.group.ref.partID }))
    if (pending && (agent !== !!previousAgent || image !== !!pending.images)) flush()
    pending ??= {
      userMessageID: row.userMessageID,
      groups: [],
      previousAssistantPart: row.previousAssistantPart,
      ...(image && { images: true }),
    }
    pending.groups.push(row.group)
  })
  flush()
  return result
}

// Saved-memory messages arrive after the answer. Attach their presentation to
// that answer while leaving durable history and ordinary quoted text untouched.
export function webMemoryUpdate(parts: Part[]) {
  const notices = parts.filter(isWebMemoryNotification)
  if (!notices.length) return
  const anchor = parts.findLast((part) => part.type === "text" && !part.synthetic && !!part.text.trim()) ?? notices[0]
  return {
    anchor: partTextKey(anchor),
    paths: [
      ...new Set(
        notices.flatMap((part) => (part.type === "text" ? (part.metadata!.memorySavedPaths as string[]) : [])),
      ),
    ],
  }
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
