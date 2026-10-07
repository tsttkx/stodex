import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"

// The CLI/CCB effort panel's model-specific choices, applied through the captured session.
export function DialogWebEffort(props: {
  model: string
  current?: string
  options: string[]
  active: () => boolean
  onSelect: (value: string) => Promise<void>
}) {
  const [state, setState] = createStore({ saving: false, error: "" })
  const choose = async (value: string) => {
    if (!props.active() || state.saving) return
    setState({ saving: true, error: "" })
    await props.onSelect(value).catch((error: unknown) => {
      if (props.active()) setState("error", error instanceof Error ? error.message : String(error))
    })
    if (props.active()) setState("saving", false)
  }
  return (
    <Dialog title="Effort">
      <div class="p-5 space-y-3" data-component="web-effort">
        <p>{props.model}</p>
        <p>Current effort level: {props.current ?? "Not supported"}</p>
        <Show when={!props.active()}>
          <p role="status">This session has changed. Reopen /effort in the current session.</p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <For each={[...props.options, "auto"]}>
          {(value) => (
            <Button
              class="w-full justify-start"
              disabled={state.saving || !props.active()}
              onClick={() => void choose(value)}
            >
              {value === props.current ? "✓ " : ""}
              {value === "auto" ? "Auto (model default)" : value}
            </Button>
          )}
        </For>
      </div>
    </Dialog>
  )
}
