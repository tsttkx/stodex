import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
import { useLanguage } from "@/context/language"
import { Show } from "solid-js"
import { invalidToolInputName, webToolOperation } from "@/utils/web-activity"

export function WebTurnThinking(props: { text?: string }) {
  const language = useLanguage()
  return (
    <div data-slot="session-turn-thinking">
      <TextShimmer text={props.text || language.t("ui.sessionTurn.status.thinking")} />
    </div>
  )
}

export function WebTurnError(props: { text: string }) {
  const language = useLanguage()
  const tool = () => invalidToolInputName(props.text)
  return (
    <div class="web-turn-error error-card" role="alert">
      <InterfaceIcon name="circle-alert" />
      <Show when={tool()} fallback={<span>{props.text}</span>}>
        {(name) => {
          const label = () => {
            const operation = webToolOperation(name())
            return operation ? language.t(operation) : name()
          }
          return (
            <div>
              <span>{language.t("web.activity.invalidToolInput", { tool: label() })}</span>
              <details>
                <summary>{language.t("web.activity.errorDetails")}</summary>
                <code>{props.text}</code>
              </details>
            </div>
          )
        }}
      </Show>
    </div>
  )
}

export function WebJumpToLatest(props: { disabled?: boolean; onClick: () => void }) {
  const language = useLanguage()
  return (
    <button
      type="button"
      aria-label={language.t("session.messages.jumpToLatest")}
      disabled={props.disabled}
      class="flex items-center justify-center w-8 h-7 px-2 py-1.5 rounded-lg border-none cursor-pointer text-v2-text-text-base"
      style={{
        "pointer-events": props.disabled ? "none" : "auto",
        background: "color-mix(in srgb, var(--v2-background-bg-base) 92%, transparent)",
        "box-shadow": "var(--v2-elevation-raised), 0px 2px 8px var(--v2-background-bg-base)",
      }}
      onClick={props.onClick}
    >
      <InterfaceIcon name="arrow-down" />
    </button>
  )
}
