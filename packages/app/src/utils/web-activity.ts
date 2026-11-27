import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import type { webTaskNotification } from "./web-task-notification"

const computerSteps = {
  list_windows: "web.activity.computer.windows",
  inspect_window: "web.activity.computer.inspect",
  move_pointer: "web.activity.computer.move",
  click_control: "web.activity.computer.click",
  set_text: "web.activity.computer.type",
  capture_window: "web.activity.computer.capture",
} as const

function computerOperation(tool: string) {
  return /^(?:mcp__computer[-_]control__|computer[-_]control_)([a-z][a-z0-9_]*)$/i.exec(tool)?.[1].toLowerCase()
}

export function webComputerStep(part: ToolPart) {
  if (part.tool === "skill" && part.state.input.name === "computer-control") return "web.activity.computer.prepare"
  const operation = computerOperation(part.tool)
  if (!operation) return
  return Object.hasOwn(computerSteps, operation)
    ? computerSteps[operation as keyof typeof computerSteps]
    : "web.activity.computer"
}

export function webComputerProcess(tools: ToolPart[]) {
  if (!tools.length) return false
  // A computer-control skill can use helper tools (e.g. a shell wait before a retry).
  // The disclosure retains each call in order, including its output and errors.
  if (webComputerStep(tools[0]) === "web.activity.computer.prepare" && tools.some(tool => computerOperation(tool.tool))) return true
  return tools.every(tool => webComputerStep(tool) !== undefined)
}

export function webActivityKind(tool: string) {
  if (computerOperation(tool)) return "computer" as const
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
