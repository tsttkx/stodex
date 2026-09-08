export * as TaskNotification from "./task-notification"

export type Status = "completed" | "failed" | "killed"

export function render(input: {
  taskID: string
  status: Status
  summary: string
  toolUseID?: string
  outputFile: string
  result?: string
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
}) {
  return [
    "<task-notification>",
    `<task-id>${input.taskID}</task-id>`,
    ...(input.toolUseID ? [`<tool-use-id>${input.toolUseID}</tool-use-id>`] : []),
    `<output-file>${input.outputFile}</output-file>`,
    `<status>${input.status}</status>`,
    `<summary>${input.summary}</summary>`,
    ...(input.result ? [`<result>${input.result}</result>`] : []),
    ...(input.usage
      ? [
          `<usage><total_tokens>${input.usage.totalTokens}</total_tokens><tool_uses>${input.usage.toolUses}</tool_uses><duration_ms>${input.usage.durationMs}</duration_ms></usage>`,
        ]
      : []),
    "</task-notification>",
  ].join("\n")
}
