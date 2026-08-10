/**
 * Bridges Dynamic Workflow terminal status changes into the host notification path.
 *
 * This follows CCB's workflow notification bridge: historical terminal runs are
 * ignored on hydration, and each live transition into a terminal state emits once.
 */
import type { DynamicWorkflowProgressStore, DynamicWorkflowRunProgress } from "./progress"

const WORKFLOW_TASK_TYPE = "local_workflow"

const TERMINAL_STATUSES: ReadonlySet<DynamicWorkflowRunProgress["status"]> = new Set(["completed", "failed", "killed"])

export type DynamicWorkflowNotifier = (run: DynamicWorkflowRunProgress, message: string) => void

export function installDynamicWorkflowNotifications(
  store: DynamicWorkflowProgressStore,
  notify: DynamicWorkflowNotifier,
) {
  const previous = new Map<string, DynamicWorkflowRunProgress["status"] | undefined>()

  const unsubscribe = store.subscribe(() => {
    store.list().forEach((run) => {
      const status = previous.get(run.runId)
      if (status === undefined) {
        previous.set(run.runId, run.status)
        return
      }
      if (status !== run.status && TERMINAL_STATUSES.has(run.status)) notify(run, buildMessage(run))
      previous.set(run.runId, run.status)
    })
  })

  return () => {
    unsubscribe()
    previous.clear()
  }
}

function buildMessage(run: DynamicWorkflowRunProgress) {
  const status =
    run.status === "completed" ? "completed successfully" : run.status === "failed" ? "failed" : "was stopped"
  const error = run.status === "failed" && run.error ? `: ${run.error}` : ""
  const result = run.error ?? formatResult(run.returnValue)

  return [
    "<task-notification>",
    `<task-id>${run.runId}</task-id>`,
    `<task-type>${WORKFLOW_TASK_TYPE}</task-type>`,
    `<status>${run.status}</status>`,
    `<summary>Workflow "${run.workflowName}" ${status}${error}</summary>`,
    ...(result ? ["<result>", result, "</result>"] : []),
    "</task-notification>",
  ].join("\n")
}

function formatResult(value: unknown) {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
