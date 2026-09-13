import type { AppState, MessageBundle } from "../state"
import type { AgentProgress } from "../../src-ccb/workflow/progress/store"

/** Provider/tool/approval state is observed, never inferred from a quiet transcript. */
export function workflowAgentActivity(input: {
  running: boolean
  permission: boolean
  starting?: boolean
  status?: AppState["status"][string]
  live?: AppState["liveActivity"][string]
  createdAt?: number
  startedAt?: number
  finishedAt?: number
  history: MessageBundle[]
}): Pick<AgentProgress, "currentActivity" | "timing"> {
  const currentActivity = (() => {
    if (!input.running) return
    if (input.permission) return { label: "Waiting for permission" }
    if (input.status?.type === "retry")
      return {
        label: `Retry ${input.status.attempt}: ${input.status.message}`,
        retryAt: input.status.next,
      }
    if (input.live?.retry)
      return {
        label: `Retry ${input.live.retry.attempt}: ${input.live.retry.error}`,
        since: input.live.retry.startedAt,
        retryAt: input.live.retry.startedAt + input.live.retry.delayMs,
      }
    if (!input.live) return input.starting ? { label: "Waiting for agent startup" } : undefined
    if (input.live.activeTools.size)
      return { label: `Tools: ${[...new Set(input.live.activeTools.values())].join(", ")}` }
    return {
      label:
        input.live.mode === "requesting"
          ? "Waiting for model response"
          : input.live.mode === "thinking"
            ? "Model thinking"
            : input.live.mode === "responding"
              ? "Model responding"
              : "Preparing tool call",
    }
  })()
  return {
    currentActivity,
    timing: {
      createdAt: input.createdAt,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      tools: input.history.flatMap((message) =>
        message.parts.flatMap((part) => {
          if (part.type !== "tool" || !("time" in part.state)) return []
          return [{ start: part.state.time.start, ...("end" in part.state.time ? { end: part.state.time.end } : {}) }]
        }),
      ),
    },
  }
}
