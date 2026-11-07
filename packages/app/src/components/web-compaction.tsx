import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Message } from "@stodex-ai/sdk/v2/client"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { webCompaction, type WebCompactionProgress } from "@/utils/web-compaction"
import { WebSessionCardIcon } from "./web-session-card-icon"
import "./web-compaction.css"

export function WebCompactionNotice(props: { message: Message; auto?: boolean }) {
  const language = useLanguage()
  const dialog = useDialog()
  const summary = () => webCompaction(props.message)
  return (
    <div class="web-compaction-notice">
      <WebSessionCardIcon kind="context" />
      <span>{language.t(props.auto ? "web.activity.autoCompacted" : "ui.messagePart.compaction")}</span>
      <Show when={summary()}>
        {(value) => (
          <button
            type="button"
            class="web-compact-summary-button"
            onClick={() => {
              const text = value().summary
              dialog.show(() => (
                <Dialog title={language.t("web.compaction.summary")} size="large">
                  <div class="web-compact-summary" data-component="compact-summary">
                    <Markdown text={text} />
                  </div>
                </Dialog>
              ))
            }}
          >
            {language.t("web.compaction.viewSummary")}
          </button>
        )}
      </Show>
    </div>
  )
}

// Completion is acknowledged only after painted frames. Hidden tabs and a
// stalled main thread cannot consume the minimum visible animation duration.
export function WebCompactionProgressView(props: { value: WebCompactionProgress; dismiss: () => void }) {
  const language = useLanguage()
  const [view, setView] = createStore({ percent: 0, seconds: 0 })
  createEffect(() => {
    const id = props.value.messageID
    const status = props.value.status
    setView("percent", 0)
    let frame = 0
    let last: number | undefined
    let painted = false
    let visible = 0
    let full = 0
    const tick = (now: number) => {
      if (props.value.messageID !== id || props.value.status !== status) return
      if (document.visibilityState !== "visible") {
        last = undefined
        painted = false
        frame = requestAnimationFrame(tick)
        return
      }
      if (last !== undefined && painted) {
        const elapsed = Math.min(50, Math.max(0, now - last))
        if (status === "completed") {
          visible += elapsed
          if (view.percent === 100) full += elapsed
          setView("percent", Math.min(100, Math.floor((visible / 650) * 100)))
          if (visible >= 900 && full >= 250) {
            if (!props.value.error) props.dismiss()
            return
          }
        }
      }
      painted = last !== undefined
      last = now
      setView("seconds", Math.max(0, Math.floor((Date.now() - props.value.started) / 1000)))
      if (status !== "failed") frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return (
    <div class="web-compact-progress" data-component="compact-progress" data-status={props.value.status}>
      <div role={props.value.error ? "alert" : "status"}>
        <span>
          {language.t(
            props.value.status === "running"
              ? "web.compaction.running"
              : props.value.status === "failed"
                ? "web.compaction.failed"
                : "ui.messagePart.compaction",
          )}
        </span>
        <Show when={props.value.status === "running"}>
          <span class="web-compact-count">
            {view.seconds}s · ↓ ≈ {Math.ceil(props.value.chars / 4).toLocaleString()} tokens
          </span>
        </Show>
      </div>
      <Show when={props.value.status !== "failed"}>
        <div
          role="progressbar"
          aria-label={language.t("command.session.compact")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={props.value.status === "completed" ? view.percent : undefined}
          class="web-compact-track"
        >
          <div
            classList={{ "web-compact-fill": true, "web-compact-indeterminate": props.value.status === "running" }}
            style={{ transform: `scaleX(${props.value.status === "running" ? 0.3 : view.percent / 100})` }}
          />
        </div>
      </Show>
      <Show when={props.value.error}>
        <div class="web-compact-error">{props.value.error}</div>
        <button type="button" onClick={props.dismiss}>
          {language.t("common.close")}
        </button>
      </Show>
    </div>
  )
}
