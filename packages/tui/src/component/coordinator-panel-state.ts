import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import type { ToastOptions } from "../ui/toast"

type Task = Pick<CoordinatorTaskSnapshot, "id" | "status"> & { blockedCode?: string }
type Outcome = { ok: boolean; status?: string; reason?: string } | undefined
type Feedback = Pick<ToastOptions, "message" | "variant">

export type BlockedAction = "clarify" | "retry" | "repair_spec" | "inspect"

const BLOCKED_POLICY: Record<string, { annotation: string; action: BlockedAction }> = {
  needs_input: { annotation: "待补充信息 · 点击处理", action: "clarify" },
  infrastructure: { annotation: "运行环境异常 · 点击重试", action: "retry" },
  production_failed: { annotation: "生产失败 · 点击重试", action: "retry" },
  missing_output: { annotation: "缺产物 · 点击重试", action: "retry" },
  unchanged_output: { annotation: "产物未更新 · 点击重试", action: "retry" },
  missing_evidence: { annotation: "缺验证记录 · 点击重试", action: "retry" },
  review_failed: { annotation: "审查失败 · 点击重试", action: "retry" },
  dependency_cancelled: { annotation: "依赖已取消 · 查看原因", action: "inspect" },
  invalid_spec: { annotation: "规格越界 · 点击处理", action: "repair_spec" },
}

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

export function retryFeedback(task: Task, outcome: Outcome): Feedback {
  if (!outcome?.ok) return { message: outcome?.reason ?? "重试失败", variant: "error" }
  if (outcome.status === "waiting") return { message: `${task.id} 已重新排队`, variant: "success" }
  return { message: `${task.id} 重试请求已记录，当前状态：${outcome.status ?? "未知"}`, variant: "warning" }
}

export function blockedAction(task: Task): BlockedAction | undefined {
  if (task.status !== "blocked") return undefined
  return BLOCKED_POLICY[task.blockedCode ?? "needs_input"]?.action ?? "inspect"
}

export function blockedAnnotation(task: Task) {
  if (task.status !== "blocked") return undefined
  return BLOCKED_POLICY[task.blockedCode ?? "needs_input"]?.annotation ?? "阻塞 · 查看原因"
}
