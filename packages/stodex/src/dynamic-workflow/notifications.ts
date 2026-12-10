/**
 * Bridges Dynamic Workflow terminal status changes into the host notification path.
 *
 * This follows CCB's workflow notification bridge: historical terminal runs are
 * ignored on hydration, and each live transition into a terminal state emits once.
 */
import type { DynamicWorkflowProgressStore, DynamicWorkflowRunProgress } from "./progress"
import { renderTaskNotification } from "@/session/task-notification"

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
  const statusText =
    run.status === "completed" ? "completed successfully" : run.status === "failed" ? "failed" : "was stopped"
  const error = run.status === "failed" && run.error ? `: ${run.error}` : ""
  const status = run.status === "completed" ? "completed" : run.status === "failed" ? "failed" : "killed"
  // The canvas result can contain arbitrary filenames or text, including a literal </result>.
  const encode = (text: string) => run.canvas ? text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") : text
  return renderTaskNotification({
    taskID: run.runId,
    taskType: WORKFLOW_TASK_TYPE,
    status,
    summary: encode(`Workflow "${run.canvas?.title || run.workflowName}" ${statusText}${error}`),
    ...(run.returnValue === undefined ? {} : {
      result: encode(typeof run.returnValue === "string" ? run.returnValue : JSON.stringify(run.returnValue)),
    }),
  })
}
