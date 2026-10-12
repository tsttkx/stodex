import type { SessionStatus } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"

export type WebSubagent = NonNullable<
  Awaited<ReturnType<DirectorySDK["client"]["v2"]["session"]["agentTasks"]>>["data"]
>["data"][number] & { teammateStatus?: "active" | "idle" | "stopped"; model?: string }

/** Runtime idleness is not a Task outcome; settlement comes from the durable task. */
export function subagentStatus(
  task: WebSubagent,
  runtime: SessionStatus | undefined,
  permission: boolean,
  question: boolean,
) {
  if (task.state === "settled") return task.outcome?.status ?? "settled"
  if (task.state === "closing") return "closing"
  if (permission) return "waiting_permission"
  if (question) return "waiting_question"
  if (runtime?.type === "retry") return "retrying"
  if (task.teammateStatus === "idle") return "idle"
  return task.state
}

export function subagentDuration(task: WebSubagent, now: number) {
  if (task.outcome?.durationMs !== undefined) return Math.max(0, task.outcome.durationMs)
  return Math.max(0, (task.state === "settled" ? task.timeUpdated : now) - task.timeCreated)
}
