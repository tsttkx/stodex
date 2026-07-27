import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"

type Task = Pick<CoordinatorTaskSnapshot, "status"> & { blockedCode?: string }

const BLOCKED_ANNOTATION: Record<string, string> = {
  needs_input: "等待 Main 提问",
  infrastructure: "运行环境异常",
  production_failed: "生产失败",
  missing_output: "缺产物",
  unchanged_output: "产物未更新",
  missing_evidence: "缺验证记录",
  review_failed: "审查失败",
  dependency_cancelled: "依赖已取消",
  invalid_spec: "等待 Architect 修订",
}

export function blockedAnnotation(task: Task) {
  if (task.status !== "blocked") return undefined
  return BLOCKED_ANNOTATION[task.blockedCode ?? "needs_input"] ?? "阻塞"
}
