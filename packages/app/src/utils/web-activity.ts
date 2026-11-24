import type { Part } from "@stodex-ai/sdk/v2"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import type { webTaskNotification } from "./web-task-notification"

export function webActivityKind(tool: string) {
  const name = tool.toLowerCase().replaceAll(/[_-]/g, "")
  if (name.startsWith("canvasworkflow")) return "workflow" as const
  if (["edit", "write", "applypatch"].includes(name)) return "edit" as const
  if (["bash", "shell", "taskoutput"].includes(name)) return "terminal" as const
  if (["webfetch", "websearch"].includes(name) || /browser|playwright/.test(name)) return "preview" as const
  if (["read", "glob", "grep", "list"].includes(name)) return "read" as const
  return "activity" as const
}

// A completed Task tool can mean admission, not completion of its child.
// Only durable structured output supplies the launch/completion distinction.
export function webAgentActivity(part: Part) {
  if (part.type !== "tool" || !["task", "agent"].includes(part.tool.toLowerCase())) return
  if (part.state.status !== "completed") return
  const data = part.state.metadata
  if (typeof data.taskID !== "string" || !["async_launched", "completed"].includes(String(data.status))) return
  const name = [part.state.input.name, data.description, part.state.input.description].find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  )
  if (!name) return
  return {
    id: data.taskID,
    childID: typeof data.agentId === "string" ? data.agentId : typeof data.sessionId === "string" ? data.sessionId : undefined,
    name,
    status: data.status === "async_launched" ? ("started" as const) : ("completed" as const),
  }
}

export function webAgentNotice(notice: ReturnType<typeof webTaskNotification>) {
  if (!notice) return
  if (notice.agentMessage) return notice.agentMessage
  const name = /^(?:Agent|Teammate) ["“]([^"”]+)["”]/.exec(notice.summary)?.[1]
  const id = extractTag(notice.text, "task-id")
  if (!id || !name || extractTag(notice.text, "task-type") === "local_workflow") return
  return { id, name }
}
