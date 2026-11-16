export * as TaskNotification from "./task-notification"

export type Status = "completed" | "failed" | "killed"

// Claude Code sub-agents docs: background results arrive on a later turn;
// the parent reports them, not the notification renderer.
export const reportingGuidance = `Background subagent results arrive as completion notifications in later turns. Wait for the completion notification before reporting a subagent's results; if the user asks about progress before it arrives, report that the subagent is still running.
The result returned by a subagent is not visible to the user. After receiving it, send the user a concise summary of its actual results, including relevant findings and limitations. Acknowledging receipt or promising a later summary is not that summary. If the user adds another task, keep previously requested result reporting unfinished unless the user explicitly cancels or replaces it. Do not mark a reporting task complete before you have reported its results. Follow the user's latest instructions and do not repeat results already reported.`

export function render(input: {
  taskID: string
  status?: Status
  summary: string
  toolUseID?: string
  outputFile?: string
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
    ...(input.outputFile && !input.outputFile.startsWith("task:") ? [`<output-file>${escape(input.outputFile)}</output-file>`] : []),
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
