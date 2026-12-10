import type { Part, UserMessage } from "@stodex-ai/sdk/v2/client"
import { ordinaryAgentMessage } from "@stodex-ai/schema/agent-message-display"
import { conversationNotification, extractTag } from "@stodex-ai/schema/task-notification-display"
import { mediaResults } from "@/components/workbench/workflow-media"

type TaskNotice = {
  partID: string
  text: string
  summary: string
  status: string
  agentMessage?: ReturnType<typeof ordinaryAgentMessage>
  canvas?: { title?: string; directory?: string; result: ReturnType<typeof mediaResults> }
}

export function webTaskNotification(message: UserMessage, parts: Part[]): TaskNotice | undefined {
  // Mixed user content and attachments keep the ordinary message surface intact.
  const part = parts[0]
  if (parts.length !== 1 || part?.type !== "text") return
  const parsed = conversationNotification(message.id, part)
  if (!parsed) return
  if (!("runId" in parsed)) return parsed
  const { runId, marked, ...notice } = parsed
  const { text, status, summary } = notice
  if (!message.id.startsWith("msg_workflow_notification_") || extractTag(text, "task-type") !== "local_workflow") return notice
  const result = mediaResults(status === "completed" ? extractTag(text, "result") : undefined)
  const delivery = part.metadata?.canvasDelivery
  if (marked && delivery && typeof delivery === "object" && "runId" in delivery && delivery.runId === runId &&
      "directory" in delivery && typeof delivery.directory === "string" && "title" in delivery && typeof delivery.title === "string") {
    return { ...notice, canvas: { title: delivery.title, directory: delivery.directory, result } }
  }
  // Previously saved media runs have the final references in their envelope only.
  if (result.files.size) return { ...notice, canvas: { title: /^Workflow "(.+)" completed successfully$/.exec(summary)?.[1], directory: undefined, result } }
  return notice
}

export function webAgentNotification(messageID: string, notice: ReturnType<typeof webTaskNotification>) {
  if (!notice) return false
  if (notice.canvas) return false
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
