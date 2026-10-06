import { Goal } from "@stodex-ai/schema/goal"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"

export function DialogGoalReplace(props: {
  goal: Goal.State
  objective: string
  onSelect: (replace: boolean) => void
}) {
  return (
    <Dialog title="Replace active goal?">
      <div class="flex flex-col gap-4 px-6 pb-6 text-14-regular text-text-strong">
        <p>A goal is already in progress. Replacing it will reset all progress and counters.</p>
        <div class="whitespace-pre-wrap break-words">{Goal.formatStatus(props.goal)}</div>
        <div class="whitespace-pre-wrap break-words">New objective: {props.objective}</div>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => props.onSelect(false)}>
            No, keep the current goal
          </Button>
          <Button onClick={() => props.onSelect(true)}>Yes, replace the goal</Button>
        </div>
      </div>
    </Dialog>
  )
}
