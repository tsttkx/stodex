import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { DynamicWorkflowRunProgress } from "@stodex-ai/sdk/v2"
import { WorkbenchSheet } from "./sheet"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import { WorkflowIcon } from "./workflow-nodes"
import { workflowTokenBudget } from "./workflow-run-error"

export type WorkflowRunAction = "pause" | "resume" | "stop" | "recover" | "rerun"

export function WorkflowRunControls(props: {
  run: DynamicWorkflowRunProgress
  busy: boolean
  onAction: (action: WorkflowRunAction) => void
}) {
  const w = useWorkflowText()
  const t = useWorkbenchText()
  const [state, set] = createStore({ confirm: undefined as "recover" | "rerun" | undefined })
  const live = () => props.run.status === "running"
  return <Show when={props.run.hostSessionID}>
    <div class="wb-run-controls" aria-label={w("runControls")}>
      <Show when={live()} fallback={<>
        <Show when={props.run.status === "failed" || props.run.status === "killed"}>
          <button type="button" disabled={props.busy} onClick={() => set("confirm", "recover")}>
            <WorkflowIcon name="play" />{w("recoverRun")}
          </button>
        </Show>
        <button type="button" disabled={props.busy} onClick={() => set("confirm", "rerun")}>
          <WorkflowIcon name="redo" />{w("rerunRun")}
        </button>
      </>}>
        <button type="button" disabled={props.busy} title={w(props.run.paused ? "resumeRunHelp" : "pauseRunHelp")}
          onClick={() => props.onAction(props.run.paused ? "resume" : "pause")}>
          <WorkflowIcon name={props.run.paused ? "play" : "pause"} />{w(props.run.paused ? "resumeRun" : "pauseRun")}
        </button>
        <button type="button" disabled={props.busy} onClick={() => props.onAction("stop")}>
          <WorkflowIcon name="stop" />{w("stopRun")}
        </button>
      </Show>
    </div>
    <Show when={state.confirm}>{action => <WorkbenchSheet title={w(action() === "recover" ? "recoverRun" : "rerunRun")}
      description={w(action() === "recover" ? "recoverRunHelp" : "rerunRunHelp")} onClose={() => set("confirm", undefined)}>
      <Show when={workflowTokenBudget(props.run.error)}><p>{w("tokenBudgetRecovery")}</p></Show>
      <div class="wb-studio-sheet-actions">
        <button type="button" class="wb-secondary" onClick={() => set("confirm", undefined)}>{t("cancel")}</button>
        <button type="button" class="wb-primary" disabled={props.busy || live()} onClick={() => {
          const next = state.confirm
          set("confirm", undefined)
          if (next) props.onAction(next)
        }}>{w(action() === "recover" ? "recoverRun" : "rerunRun")}</button>
      </div>
    </WorkbenchSheet>}</Show>
  </Show>
}
