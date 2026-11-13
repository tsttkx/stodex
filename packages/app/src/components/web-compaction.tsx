import { createEffect, createMemo, on, onCleanup, Show } from "solid-js"
import type { Message } from "@stodex-ai/sdk/v2/client"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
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
      <Show
        when={summary()}
        fallback={<span>{language.t(props.auto ? "web.activity.autoCompacted" : "ui.messagePart.compaction")}</span>}
      >
        {(value) => (
          <button
            type="button"
            class="web-compact-summary-button"
            aria-label={language.t("web.compaction.viewSummary")}
            title={language.t("web.compaction.viewSummary")}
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
            {language.t(props.auto ? "web.activity.autoCompacted" : "ui.messagePart.compaction")}
          </button>
        )}
      </Show>
    </div>
  )
}

export function WebCompactionFailureNotice(props: { interrupted: boolean }) {
  const language = useLanguage()
  return (
    <div class="web-compaction-failure" data-component="compact-failure" role="status">
      <WebSessionCardIcon kind="context" />
      <div>
        <span>{language.t(props.interrupted ? "web.compaction.interrupted" : "web.compaction.failed")}</span>
        <p>{language.t("web.compaction.historyKept")}</p>
      </div>
    </div>
  )
}

// Only completion needs a paint timer. Streaming summary deltas must not
// restart it or create a perpetual animation loop while the model is working.
export function WebCompactionProgressView(props: { value: WebCompactionProgress; dismiss: () => void }) {
  const language = useLanguage()
  const phase = createMemo(() => `${props.value.messageID}:${props.value.status}`)
  createEffect(
    on(phase, () => {
      if (props.value.status !== "completed" || props.value.error) return
      let frame = 0
      let last: number | undefined
      let painted = false
      let visible = 0
      const tick = (now: number) => {
        if (document.visibilityState !== "visible") {
          last = undefined
          painted = false
          frame = requestAnimationFrame(tick)
          return
        }
        if (last !== undefined && painted) visible += Math.min(50, Math.max(0, now - last))
        if (visible >= 900) return props.dismiss()
        painted = last !== undefined
        last = now
        frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
      onCleanup(() => cancelAnimationFrame(frame))
    }),
  )
  return (
    <div class="web-compact-progress" data-component="compact-progress" data-status={props.value.status}>
      <div class="web-compact-status" role={props.value.error ? "alert" : "status"}>
        <WebSessionCardIcon kind="context" />
        <TextShimmer
          text={language.t(
            props.value.status === "running"
              ? "web.compaction.running"
              : props.value.status === "failed"
                ? "web.compaction.failed"
                : props.value.reason === "auto"
                  ? "web.activity.autoCompacted"
                  : "ui.messagePart.compaction",
          )}
          active={props.value.status === "running"}
        />
      </div>
      <Show when={props.value.error}>
        <div class="web-compact-error">{props.value.error}</div>
        <button type="button" onClick={props.dismiss}>
          {language.t("common.close")}
        </button>
      </Show>
    </div>
  )
}
