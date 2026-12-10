import { ordinaryAgentMessage } from "./agent-message-display"
import { Schema } from "effect"

const decodeArchive = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  status: Schema.Literals(["completed", "partial", "failed"]),
  directory: Schema.String,
  count: Schema.Number,
  errors: Schema.Array(Schema.String),
})))

export function extractTag(content: string, tagName: string) {
  const match = content.match(
    new RegExp(`<${escapeRegExp(tagName)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapeRegExp(tagName)}>`),
  )
  return (
    match?.[1]?.replace(/&(lt|gt|amp);/g, (entity) => (entity === "&lt;" ? "<" : entity === "&gt;" ? ">" : "&")) ?? null
  )
}

export function taskNotificationSummary(content: string) {
  const summary = extractTag(content, "summary")
  if (summary && extractTag(content, "status") === "failed" && extractTag(content, "task-type") === "local_workflow") {
    const result = extractTag(content, "result")
    const failure = (result ? (extractTag(result, "coordinator-event") ?? result) : "")
      .replace(/<!--planning-session:[\s\S]*?-->/g, "")
      .trim()
    return failure && failure !== summary ? `${summary}\n${failure}` : summary
  }
  if (
    !summary ||
    extractTag(content, "status") !== "completed" ||
    !/^Agent "[\s\S]*" (completed|finished)$/.test(summary)
  )
    return summary
  const finished = summary.replace(/ completed$/, " finished")
  const rawDuration = extractTag(content, "duration_ms")
  if (!rawDuration?.trim()) return finished
  const duration = Number(rawDuration)
  if (!Number.isSafeInteger(duration) || duration < 0) return finished
  const seconds = Math.floor(duration / 1000)
  const elapsed = [
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : undefined,
    seconds >= 60 ? `${Math.floor(seconds / 60) % 60}m` : undefined,
    `${seconds % 60}s`,
  ]
    .filter(Boolean)
    .join(" ")
  return `${finished} · ${elapsed}`
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Used by both the conversation transcript and its lightweight navigation index.
export function conversationNotification(messageID: string, part: { id: string; text: string; metadata?: Record<string, unknown> }) {
  const agentMessage = ordinaryAgentMessage(part)
  if (agentMessage) return {
    partID: part.id, text: agentMessage.message, summary: agentMessage.summary || agentMessage.name, status: "", agentMessage,
  }
  const text = part.text.trim()
  const origin = part.metadata?.origin
  const team = part.metadata?.teamMessage
  if (
    typeof origin === "object" &&
    origin !== null &&
    "kind" in origin &&
    origin.kind === "team-message" &&
    "sessionID" in origin &&
    typeof origin.sessionID === "string" &&
    typeof team === "object" &&
    team !== null &&
    "from" in team &&
    typeof team.from === "string" &&
    "senderSessionID" in team &&
    team.senderSessionID === origin.sessionID &&
    /^<teammate-message\s[^>]*>[\s\S]*<\/teammate-message>$/.test(text)
  )
    return { partID: part.id, text: part.text, summary: team.from, status: "" }
  const marked =
    part.metadata?.taskNotification === true &&
    typeof origin === "object" &&
    origin !== null &&
    "kind" in origin &&
    origin.kind === "task-notification"
  // Older ordinary-task admissions did not project origin metadata. Their durable
  // reserved IDs plus a complete envelope distinguish them from pasted user XML.
  const reserved = ["msg_task_notification_", "msg_monitor_", "msg_workflow_notification_"].some((prefix) =>
    messageID.startsWith(prefix),
  )
  // Canvas delivery appends its archive receipt after the envelope. Validate
  // that known suffix, retaining the original text for history and model input.
  const archive = messageID.startsWith("msg_workflow_notification_")
    ? /^([\s\S]*)\n资料空间归档结果：(\{[\s\S]*\})$/.exec(text)
    : undefined
  const body = archive && decodeArchive(archive[2])._tag === "Some" ? archive[1] : text
  const workflowContext = messageID.startsWith("msg_workflow_notification_")
    ? body.replace(/\s*<workflow-user-decisions>[\s\S]*<\/workflow-user-decisions>\s*$/, "")
    : text
  if ((!marked && !reserved) || !/^<task-notification>\s*[\s\S]*<\/task-notification>$/.test(workflowContext)) return
  const runId = extractTag(text, "task-id")
  if (!runId) return
  const summary = taskNotificationSummary(text)
  if (!summary) return
  const status = extractTag(text, "status") ?? ""
  return { partID: part.id, text: part.text, summary, status, marked, runId }
}
