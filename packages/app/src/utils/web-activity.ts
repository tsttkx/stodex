import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import type { webTaskNotification } from "./web-task-notification"

const computerSteps = {
  actions: "web.activity.computer.actions",
  launch_app: "web.activity.computer.launch",
  list_windows: "web.activity.computer.windows",
  inspect_window: "web.activity.computer.inspect",
  move_pointer: "web.activity.computer.move",
  hover_point: "web.activity.computer.move",
  click_control: "web.activity.computer.click",
  set_text: "web.activity.computer.type",
  capture_window: "web.activity.computer.capture",
  click_point: "web.activity.computer.clickPoint",
  drag_pointer: "web.activity.computer.drag",
  press_key: "web.activity.computer.key",
  scroll_window: "web.activity.computer.scroll",
} as const

const modelOperations = {
  list: "web.activity.operation.listModels",
  chat: "web.activity.operation.chat",
  image: "web.activity.operation.image",
  video: "web.activity.operation.video",
  video_status: "web.activity.operation.videoStatus",
  speech: "web.activity.operation.speech",
  transcription: "web.activity.operation.transcription",
} as const

const videoOperations = {
  transcribe: "web.activity.operation.transcription",
  probe_media: "web.activity.operation.probeMedia",
  extract_frames: "web.activity.operation.extractFrames",
  edit_clip: "web.activity.operation.editClip",
  assemble: "web.activity.operation.assemble",
  write_subtitles: "web.activity.operation.writeSubtitles",
  burn_subtitles: "web.activity.operation.burnSubtitles",
  dub: "web.activity.operation.dub",
  detect_pauses: "web.activity.operation.detectPauses",
  render_frames: "web.activity.operation.renderFrames",
  replace_subject: "web.activity.operation.replaceSubject",
} as const

export function webToolOperation(tool: string, input: Record<string, unknown> = {}) {
  if (tool === "call_model") {
    const action = input.action ?? input.task
    return typeof action === "string" && Object.hasOwn(modelOperations, action)
      ? modelOperations[action as keyof typeof modelOperations] : "web.activity.operation.model"
  }
  // Plugin installations namespace the server with a hash. Only interpret names owned by video-edit.
  const match = /^(?:mcp__video-edit(?:-[a-f\d]{8})?__|video-edit(?:-[a-f\d]{8})?_)([a-z_]+)$/i.exec(tool)
  const operation = match?.[1].toLowerCase()
  if (operation && Object.hasOwn(videoOperations, operation)) return videoOperations[operation as keyof typeof videoOperations]
}

export function invalidToolInputName(error: string) {
  return /^(?:Error:\s*)?Invalid JSON input for [\w.-]+ tool call ([\w.-]+)$/i.exec(error.trim())?.[1]
}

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

export function webActivityKind(tool: string, input?: Record<string, unknown>) {
  if (computerOperation(tool)) return "computer" as const
  if (tool === "call_model") {
    const action = input?.action ?? input?.task
    if (action === "image") return "images" as const
    if (action === "video" || action === "video_status") return "video" as const
    return "model" as const
  }
  if (tool === "workspace_read" || tool === "workspace_write") {
    const data = input?.data
    if (input?.kind === "experience" || (data && typeof data === "object" && "kind" in data && data.kind === "experience")) return "experience" as const
    return "library" as const
  }
  if (tool === "skill") return input?.name === "computer-control" ? "computer" as const : "skill" as const
  if (webToolOperation(tool)) return "video" as const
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
