export * as TaskNotification from "./task-notification"

export type Status = "completed" | "failed" | "killed"

export function render(input: {
  taskID: string
  status?: Status
  summary: string
  toolUseID?: string
  outputFile: string
  result?: string
  event?: string
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
}) {
  return [
    "<task-notification>",
    `<task-id>${escape(input.taskID)}</task-id>`,
    ...(input.toolUseID ? [`<tool-use-id>${escape(input.toolUseID)}</tool-use-id>`] : []),
    `<output-file>${escape(input.outputFile)}</output-file>`,
    ...(input.status ? [`<status>${input.status}</status>`] : []),
    `<summary>${escape(input.summary)}</summary>`,
    ...(input.result ? [`<result>${escape(input.result)}</result>`] : []),
    ...(input.event ? [`<event>${escape(input.event)}</event>`] : []),
    ...(input.usage
      ? [
          `<usage><total_tokens>${input.usage.totalTokens}</total_tokens><tool_uses>${input.usage.toolUses}</tool_uses><duration_ms>${input.usage.durationMs}</duration_ms></usage>`,
        ]
      : []),
    "</task-notification>",
  ].join("\n")
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
