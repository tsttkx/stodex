import type { Part, UserMessage } from "@stodex-ai/sdk/v2/client"
import { ordinaryAgentMessage } from "@stodex-ai/schema/agent-message-display"
import { extractTag, taskNotificationSummary } from "@stodex-ai/schema/task-notification-display"

export function webTaskNotification(message: UserMessage, parts: Part[]) {
  // Mixed user content and attachments keep the ordinary message surface intact.
  const part = parts[0]
  if (parts.length !== 1 || part?.type !== "text") return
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
    message.id.startsWith(prefix),
  )
  const workflowContext = message.id.startsWith("msg_workflow_notification_")
    ? text.replace(/\s*<workflow-user-decisions>[\s\S]*<\/workflow-user-decisions>\s*$/, "")
    : text
  if ((!marked && !reserved) || !/^<task-notification>\s*[\s\S]*<\/task-notification>$/.test(workflowContext)) return
  if (!extractTag(text, "task-id")) return
  const summary = taskNotificationSummary(text)
  if (!summary) return
  return { partID: part.id, text: part.text, summary, status: extractTag(text, "status") ?? "" }
}

export function webAgentNotification(messageID: string, notice: ReturnType<typeof webTaskNotification>) {
  if (!notice) return false
  if (notice.agentMessage) return true
  return (
    /^<teammate-message\s/.test(notice.text.trim()) ||
    messageID.startsWith("msg_team_result_") ||
    messageID.startsWith("msg_workflow_notification_") ||
    ["local_agent", "local_workflow"].includes(extractTag(notice.text, "task-type") ?? "") ||
    (/^task_/.test(extractTag(notice.text, "task-id") ?? "") && /^Agent ["“]/.test(notice.summary)) ||
    /^ses_(?:team_)?/.test(extractTag(notice.text, "task-id") ?? "")
  )
}

export function webAgentPart(part: Part) {
  if (part.type === "text") {
    const event = part.metadata?.workflowInteraction
    return (
      part.synthetic === true &&
      part.metadata?.modelVisible === false &&
      !!event &&
      typeof event === "object" &&
      "kind" in event &&
      event.kind === "permission"
    )
  }
  if (part.type !== "tool") return false
  const name = part.tool.toLowerCase().replaceAll(/[_-]/g, "")
  if (
    [
      "task",
      "agent",
      "listagents",
      "teamcreate",
      "teamdelete",
      "sendmessage",
      "taskcreate",
      "taskget",
      "tasklist",
      "taskupdate",
      "workflow",
      "coordinatorexecution",
      "coordinatorgraph",
      "coordinatorlisten",
      "coordinatorstatus",
      "coordinatortick",
    ].includes(name)
  )
    return true
  // TaskOutput/TaskStop also control background shells, which keep their normal activity rows.
  return (
    ["taskoutput", "taskstop"].includes(name) &&
    typeof part.state.input.task_id === "string" &&
    /^(task_|ses_)/.test(part.state.input.task_id)
  )
}
