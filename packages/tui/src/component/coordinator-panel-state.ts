import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import type { ToastOptions } from "../ui/toast"

type Task = Pick<CoordinatorTaskSnapshot, "id" | "status" | "blockedCode">
type Outcome = { ok: boolean; status?: string; reason?: string } | undefined
type Feedback = Pick<ToastOptions, "message" | "variant">

export function clarificationFeedback(task: Task, outcome: Outcome): Feedback {
  if (!outcome?.ok) return { message: outcome?.reason ?? "操作失败", variant: "error" }
  if (outcome.status === "blocked") {
    return {
      message: `${task.id} 已记录说明；规格越界需 Architect 修订任务图后才能继续`,
      variant: "warning",
    }
  }
  return { message: `${task.id} 已解冻`, variant: "success" }
}

export function blockedAnnotation(task: Task) {
  if (task.status !== "blocked") return undefined
  return task.blockedCode === "invalid_spec" ? "规格越界 · 点击补充说明" : "待澄清 · 点击澄清"
}
