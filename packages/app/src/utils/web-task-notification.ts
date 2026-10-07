import type { Part, UserMessage } from "@stodex-ai/sdk/v2/client"
import { extractTag, taskNotificationSummary } from "@stodex-ai/schema/task-notification-display"

export function webTaskNotification(message: UserMessage, parts: Part[]) {
  // Mixed user content and attachments keep the ordinary message surface intact.
  const part = parts[0]
  if (parts.length !== 1 || part?.type !== "text") return
  const text = part.text.trim()
  const origin = part.metadata?.origin
  const marked =
    part.metadata?.taskNotification === true &&
    typeof origin === "object" &&
    origin !== null &&
    "kind" in origin &&
    origin.kind === "task-notification"
  // Older ordinary-task admissions did not project origin metadata. Their durable
  // reserved IDs plus a complete envelope distinguish them from pasted user XML.
  const reserved = ["msg_task_notification_", "msg_monitor_", "msg_workflow_notification_"].some((prefix) =>
    message.id.startsWith(prefix),
  )
  if ((!marked && !reserved) || !/^<task-notification>\s*[\s\S]*<\/task-notification>$/.test(text)) return
  if (!extractTag(text, "task-id")) return
  const summary = taskNotificationSummary(text)
  if (!summary) return
  return { partID: part.id, text: part.text, summary, status: extractTag(text, "status") ?? "" }
}
