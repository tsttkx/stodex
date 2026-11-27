import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
import { useLanguage } from "@/context/language"

export function WebTurnThinking(props: { text?: string }) {
  const language = useLanguage()
  return (
    <div data-slot="session-turn-thinking">
      <TextShimmer text={props.text || language.t("ui.sessionTurn.status.thinking")} />
    </div>
  )
}

export function WebTurnError(props: { text: string }) {
  return (
    <div class="web-turn-error error-card" role="alert">
      <InterfaceIcon name="circle-alert" />
      <span>{props.text}</span>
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
