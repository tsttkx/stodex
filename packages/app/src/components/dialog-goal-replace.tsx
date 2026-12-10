import { Goal } from "@stodex-ai/schema/goal"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"

export function DialogGoalReplace(props: {
  goal: Goal.State
  objective: string
  onSelect: (replace: boolean) => void
}) {
  return (
    <WebCommandDialog title="Replace active goal?">
      <div class="flex flex-col gap-4">
        <p>A goal is already in progress. Replacing it will reset all progress and counters.</p>
        <div class="whitespace-pre-wrap break-words">{Goal.formatStatus(props.goal)}</div>
        <div class="whitespace-pre-wrap break-words">New objective: {props.objective}</div>
        <div class="flex justify-end gap-2">
          <ButtonV2 variant="outline" onClick={() => props.onSelect(false)}>
            No, keep the current goal
          </ButtonV2>
          <ButtonV2 onClick={() => props.onSelect(true)}>Yes, replace the goal</ButtonV2>
        </div>
      </div>
    </WebCommandDialog>
  )
}
