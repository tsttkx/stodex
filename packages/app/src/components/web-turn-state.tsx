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
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6.4" />
        <path d="M8 4.6v4" />
        <circle cx="8" cy="11" r=".7" fill="currentColor" stroke="none" />
      </svg>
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
      class="flex items-center justify-center w-8 h-7 px-2 py-1.5 rounded-lg border-none cursor-pointer text-v2-text-text-base backdrop-blur-[2px]"
      style={{
        "pointer-events": props.disabled ? "none" : "auto",
        background: "color-mix(in srgb, var(--v2-background-bg-base) 92%, transparent)",
        "box-shadow": "var(--v2-elevation-raised), 0px 2px 8px var(--v2-background-bg-base)",
      }}
      onClick={props.onClick}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M12.3333 8.66665L8 13L3.66667 8.66665M8 12.6667V2.83332"
          stroke="currentColor"
          stroke-linecap="square"
        />
      </svg>
    </button>
  )
}
