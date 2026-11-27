import { onMount, Show } from "solid-js"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { useLanguage } from "@/context/language"
import { WebSubagentIcon } from "./web-subagent-icon"
import "./web-loading-ring.css"

export function WebSubagentHeading(props: {
  seed: string
  name: string
  description?: string
  model?: string
  variant?: string
  status?: string
  onBack: () => void
}) {
  const language = useLanguage()
  let back: HTMLButtonElement | undefined
  onMount(() => back?.focus({ preventScroll: true }))
  return (
    <header class="web-subagent-heading">
      <IconButton
        ref={back}
        icon="arrow-left"
        variant="ghost"
        data-action="subagent-back"
        aria-label={language.t("common.goBack")}
        onClick={props.onBack}
      />
      <WebSubagentIcon seed={props.seed} />
      <strong title={props.description}>{props.name}</strong>
      <Show when={props.status}>{status => <span role="status">{status()}</span>}</Show>
      <span>{[props.model, props.variant].filter(Boolean).join(" · ")}</span>
    </header>
  )
}

export function WebSubagentLoading() {
  const language = useLanguage()
  return (
    <div class="web-subagent-loading" role="status" aria-label={language.t("common.loading")}>
      <span class="web-loading-ring" aria-hidden="true" />
    </div>
  )
}
