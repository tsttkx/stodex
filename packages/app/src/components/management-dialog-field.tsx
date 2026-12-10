import { TextInputV2 } from "@stodex-ai/ui/v2/text-input-v2"
import { TextareaV2 } from "@stodex-ai/ui/v2/textarea-v2"
import { createUniqueId, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { writeWebClipboard, webCopyError } from "@/utils/web-copy"
import "./management-dialog.css"

export function ManagementDialogField(props: {
  label: string
  description?: string
  value?: string
  onChange?: (value: string) => void
  placeholder?: string
  name?: string
  type?: "text" | "password"
  multiline?: boolean
  autofocus?: boolean
  readOnly?: boolean
  disabled?: boolean
  copyable?: boolean
  error?: string
  spellcheck?: JSX.HTMLAttributes<HTMLInputElement>["spellcheck"]
  class?: string
}) {
  const id = createUniqueId()
  const language = useLanguage()
  const [state, setState] = createStore({ copied: false, copyError: "" })
  const lifetime = { active: true }
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => { lifetime.active = false; clearTimeout(timer) })
  const copy = () => {
    if (!props.copyable) return
    void writeWebClipboard(props.value ?? "", () => lifetime.active).then(() => {
      if (!lifetime.active) return
      clearTimeout(timer)
      setState({ copied: true, copyError: "" })
      timer = setTimeout(() => setState("copied", false), 2000)
    }, (error) => { if (lifetime.active) setState("copyError", webCopyError(error)) })
  }
  const describedBy = () => [props.description && `${id}-description`, props.error && `${id}-error`].filter(Boolean).join(" ") || undefined
  return (
    <div class="management-dialog-field">
      <label for={id}>{props.label}</label>
      <Show when={props.multiline} fallback={
        <TextInputV2 id={id} class={props.class} type={props.type ?? "text"} appearance="large"
          value={props.value ?? ""} name={props.name} placeholder={props.placeholder} autofocus={props.autofocus}
          readOnly={props.readOnly} disabled={props.disabled} spellcheck={props.spellcheck}
          invalid={!!props.error} aria-describedby={describedBy()}
          showCopyButton={props.copyable} copyLabel={language.t(state.copied ? "session.share.copy.copied" : "web.header.copy")}
          onClick={props.copyable ? copy : undefined} onCopyClick={copy}
          onInput={(event) => props.onChange?.(event.currentTarget.value)} />
      }>
        <TextareaV2 id={id} class={props.class} value={props.value ?? ""} name={props.name}
          placeholder={props.placeholder} autofocus={props.autofocus} readOnly={props.readOnly}
          disabled={props.disabled} spellcheck={props.spellcheck} invalid={!!props.error}
          aria-describedby={describedBy()} onInput={(event) => props.onChange?.(event.currentTarget.value)} />
      </Show>
      <Show when={props.description}><p id={`${id}-description`}>{props.description}</p></Show>
      <Show when={props.error}><p id={`${id}-error`} role="alert">{props.error}</p></Show>
      <Show when={state.copyError}><p role="alert">{state.copyError}</p></Show>
    </div>
  )
}
