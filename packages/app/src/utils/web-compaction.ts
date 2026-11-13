import type { AssistantMessage, Event, Message, Part, SessionMessage } from "@stodex-ai/sdk/v2/client"

export type WebCompactionSummary = Pick<
  Extract<SessionMessage, { type: "compaction" }>,
  "reason" | "summary" | "recent" | "tokenEstimate"
>
export type WebCompactionMessage = AssistantMessage & { usageKnown: false; webCompaction: WebCompactionSummary }
export type WebCompactionProgress = {
  messageID: string
  requestID?: string
  reason: "auto" | "manual"
  status: "running" | "completed" | "failed" | "interrupted"
  started: number
  chars: number
  error?: string
}
export type WebCompactionEvent = Extract<Event, { type: `session.next.compaction.${string}` }>

export function webCompaction(message: Message | undefined) {
  return message?.role === "assistant" ? (message as Partial<WebCompactionMessage>).webCompaction : undefined
}

export function webCompactionFailure(part: Part) {
  if (part.type !== "text") return
  const failure = part.metadata?.compactionFailure
  if (
    !failure ||
    typeof failure !== "object" ||
    !("reason" in failure) ||
    (failure.reason !== "auto" && failure.reason !== "manual")
  )
    return
  return { interrupted: "interrupted" in failure && failure.interrupted === true }
}

// EventV2's live JSON can encode DateTime as ISO text even when the legacy
// SDK advertises milliseconds. Normalize only at this display boundary.
export function webCompactionTimestamp(value: number | string) {
  const timestamp = typeof value === "number" ? value : Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}

export function updateWebCompaction(
  current: WebCompactionProgress | undefined,
  event: WebCompactionEvent,
): WebCompactionProgress {
  const props = event.properties
  const timestamp = webCompactionTimestamp(props.timestamp)
  if (current && current.messageID !== props.messageID && current.started > timestamp) return current
  const base =
    current?.messageID === props.messageID
      ? current
      : {
          messageID: props.messageID,
          requestID: "requestID" in props ? props.requestID : undefined,
          reason: "reason" in props ? props.reason : "auto",
          status: "running" as const,
          started: timestamp,
          chars: 0,
        }
  if (event.type === "session.next.compaction.started") return base
  if (event.type === "session.next.compaction.delta") {
    if (base.status !== "running") return base
    const chars =
      event.properties.responseLength === undefined
        ? base.chars + event.properties.text.length
        : Math.max(base.chars, event.properties.responseLength)
    return { ...base, chars }
  }
  if (event.type === "session.next.compaction.ended")
    return {
      ...base,
      status: "completed",
      reason: event.properties.reason,
      chars: event.properties.text.length,
      error: undefined,
    }
  if (event.properties.interrupted && !event.properties.committed)
    return base.status === "completed" ? base : { ...base, status: "interrupted", error: undefined }
  return { ...base, status: event.properties.committed ? "completed" : "failed", error: event.properties.error }
}
