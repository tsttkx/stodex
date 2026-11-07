import { Popover } from "@kobalte/core/popover"
import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import { useLanguage } from "@/context/language"
import type { useLocal } from "@/context/local"
import { useSync } from "@/context/sync"
import { Icon } from "@stodex-ai/ui/icon"
import { ModelSelectorPopoverV2 } from "../dialog-select-model"

export function WebEffortControl(props: {
  model: ReturnType<typeof useLocal>["model"]
  hasEffort: boolean
  paid: boolean
  onUnpaidClick: () => void
  onClose: (isCurrent?: () => boolean) => void
}) {
  let trigger: HTMLButtonElement | undefined
  const language = useLanguage()
  const sync = useSync()
  const [state, setState] = createStore({ open: false, selectModel: false, modelOpen: false })
  const levels = createMemo(() => props.model.variant.list())
  const current = createMemo(() => {
    const model = props.model.current()
    return ModelEffort.displayedEffort(
      model,
      props.model.variant.current(),
      model ? sync().data.config.provider?.[model.provider.id]?.options : undefined,
    )
  })
  const label = (value: string | undefined) => {
    const labels: Record<string, string> = {
      none: "关闭",
      minimal: "最低",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "极高",
      max: "最高",
      ultra: "超高",
    }
    if (!value) return language.t("common.default")
    return language.locale().startsWith("zh") ? (labels[value] ?? value) : value
  }
  const index = () => Math.max(0, levels().indexOf(current() ?? ""))
  const title = () => (language.locale().startsWith("zh") ? "选择推理强度" : "Reasoning effort")

  return (
    <>
      <Popover
        placement="top-end"
        gutter={8}
        modal={false}
        open={state.open}
        onOpenChange={(open) => setState("open", open)}
      >
        <Show when={props.hasEffort} fallback={
          <button
            type="button"
            ref={trigger}
            data-action="prompt-model"
            class="web-effort-trigger"
            aria-haspopup="menu"
            aria-expanded={state.modelOpen}
            onClick={() => props.paid ? setState("modelOpen", !state.modelOpen) : props.onUnpaidClick()}
          >
            <span class="web-model-name">{props.model.current()?.name ?? language.t("dialog.model.select.title")}</span>
            <Icon name="chevron-down" size="small" />
          </button>
        }>
          <Popover.Trigger
            type="button"
            ref={trigger}
            data-action="prompt-model"
            class="web-effort-trigger"
            aria-expanded={state.open || state.modelOpen}
            aria-label={props.model.current()?.name ?? title()}
            aria-description={`${title()}: ${label(current())}`}
            title={`${title()}: ${label(current())}`}
          >
            <span class="web-effort-caption">
              <span class="web-effort-identity" aria-hidden={state.open}>
                <span class="web-model-name">{props.model.current()?.name}</span>
                <span data-action="prompt-model-variant">{label(current())}</span>
              </span>
              <span class="web-effort-open-label" aria-hidden={!state.open}>{title()}</span>
            </span>
            <Icon name="chevron-down" size="small" />
          </Popover.Trigger>
        </Show>
        <Popover.Portal>
          <Popover.Content
            class="web-effort-popover"
            aria-label={title()}
            onCloseAutoFocus={(event) => {
              if (!state.selectModel) return
              event.preventDefault()
              setState("selectModel", false)
              queueMicrotask(() => props.paid ? setState("modelOpen", true) : props.onUnpaidClick())
            }}
          >
            <div class="web-effort-heading">
              <Popover.Title>{label(current())}</Popover.Title>
              <button
                type="button"
                aria-label={language.locale().startsWith("zh") ? "恢复模型默认强度" : "Reset to model default"}
                onClick={() => props.model.variant.set(undefined)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.1"
                  aria-hidden="true"
                >
                  <path d="M3 5a5.5 5.5 0 1 1-1 4M3 1v4h4" />
                </svg>
              </button>
            </div>
            <button type="button" class="web-effort-model" onClick={() => setState({ open: false, selectModel: true })}>
              <span>{props.model.current()?.name}</span>
              <Icon name="chevron-right" size="small" />
            </button>
            <div
              class="web-effort-slider"
              style={{ "--effort-progress": `${levels().length > 1 ? (index() / (levels().length - 1)) * 100 : 0}%` }}
            >
              <div class="web-effort-track" />
              <div class="web-effort-ticks" aria-hidden="true">
                <For each={levels()}>{(_, i) => <span data-filled={i() <= index()} />}</For>
              </div>
              <input
                type="range"
                min="0"
                max={Math.max(0, levels().length - 1)}
                step="1"
                value={index()}
                aria-label={title()}
                aria-valuetext={label(current())}
                onInput={(event) => props.model.variant.set(levels()[Number(event.currentTarget.value)])}
              />
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
      <Show when={props.paid}>
        <ModelSelectorPopoverV2
          model={props.model}
          anchor={() => trigger}
          open={state.modelOpen}
          onOpenChange={(open) => setState("modelOpen", open)}
          onClose={(isCurrent) =>
            props.onClose(() => !state.open && !state.selectModel && !state.modelOpen && (isCurrent?.() ?? true))
          }
        />
      </Show>
    </>
  )
}
