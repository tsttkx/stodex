import { useLanguage } from "@/context/language"
import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"

// The CLI/CCB effort panel's model-specific choices, applied through the captured session.
export function DialogWebEffort(props: {
  model: string
  current?: string
  options: string[]
  active: () => boolean
  onSelect: (value: string) => Promise<void>
}) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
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
    <WebCommandDialog title={l("推理强度", "Reasoning effort")}>
      <div class="space-y-3" data-component="web-effort">
        <p>{props.model}</p>
        <p>
          {l("当前推理强度", "Current effort level")}: {props.current ?? l("不支持", "Not supported")}
        </p>
        <Show when={!props.active()}>
          <p role="status">
            {l(
              "会话已切换，请在当前会话重新打开推理强度。",
              "This session has changed. Reopen /effort in the current session.",
            )}
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <For each={[...props.options, "auto"]}>
          {(value) => (
            <ButtonV2
              class="w-full justify-start"
              disabled={state.saving || !props.active()}
              onClick={() => void choose(value)}
            >
              {value === props.current ? "✓ " : ""}
              {value === "auto" ? l("自动（模型默认）", "Auto (model default)") : value}
            </ButtonV2>
          )}
        </For>
      </div>
    </WebCommandDialog>
  )
}
