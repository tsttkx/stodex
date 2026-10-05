export const TASK_NOTIFICATION_TAG = "task-notification"
export const TASK_ID_TAG = "task-id"
export const TOOL_USE_ID_TAG = "tool-use-id"
export const TASK_TYPE_TAG = "task-type"
export const OUTPUT_FILE_TAG = "output-file"
export const STATUS_TAG = "status"
export const SUMMARY_TAG = "summary"
export const WORKTREE_TAG = "worktree"
export const WORKTREE_PATH_TAG = "worktreePath"
export const WORKTREE_BRANCH_TAG = "worktreeBranch"

export type TaskNotificationStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "blocked"
  | "paused"
  | "cancelled"
  | "warning"

export function renderTaskNotification(input: {
  taskID: string
  status: TaskNotificationStatus
  summary: string
  toolUseID?: string
  taskType?: string
  outputFile?: string
  result?: string
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
  worktree?: {
    path: string
    branch?: string
  }
}) {
  return [
    `<${TASK_NOTIFICATION_TAG}>`,
    `<${TASK_ID_TAG}>${input.taskID}</${TASK_ID_TAG}>`,
    ...(input.toolUseID ? [`<${TOOL_USE_ID_TAG}>${input.toolUseID}</${TOOL_USE_ID_TAG}>`] : []),
    ...(input.taskType ? [`<${TASK_TYPE_TAG}>${input.taskType}</${TASK_TYPE_TAG}>`] : []),
    ...(input.outputFile ? [`<${OUTPUT_FILE_TAG}>${input.outputFile}</${OUTPUT_FILE_TAG}>`] : []),
    `<${STATUS_TAG}>${input.status}</${STATUS_TAG}>`,
    `<${SUMMARY_TAG}>${input.summary}</${SUMMARY_TAG}>`,
    ...(input.result ? [`<result>${input.result}</result>`] : []),
    ...(input.usage
      ? [
          `<usage><total_tokens>${input.usage.totalTokens}</total_tokens><tool_uses>${input.usage.toolUses}</tool_uses><duration_ms>${input.usage.durationMs}</duration_ms></usage>`,
        ]
      : []),
    ...(input.worktree
      ? [
          `<${WORKTREE_TAG}><${WORKTREE_PATH_TAG}>${input.worktree.path}</${WORKTREE_PATH_TAG}>${input.worktree.branch ? `<${WORKTREE_BRANCH_TAG}>${input.worktree.branch}</${WORKTREE_BRANCH_TAG}>` : ""}</${WORKTREE_TAG}>`,
        ]
      : []),
    `</${TASK_NOTIFICATION_TAG}>`,
  ].join("\n")
}
