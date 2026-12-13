import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Popover } from "@kobalte/core/popover"
import { For, Show, createEffect, createMemo, createUniqueId, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocation } from "@solidjs/router"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import { useLanguage } from "@/context/language"
import type { useLocal } from "@/context/local"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { Icon } from "@stodex-ai/ui/icon"
import { ModelSelectorPopoverV2 } from "../dialog-select-model"
import { useSessionModelSync } from "./use-session-model-sync"
import { webComposerRoute, webComposerSurfaceEvent } from "./web-composer-surface"

type WebEffortControlProps = {
  sessionID?: string
  model: ReturnType<typeof useLocal>["model"]
  hasEffort: boolean
  paid: boolean
  onUnpaidClick: () => void
  onClose: (isCurrent?: () => boolean) => void
}

export function WebEffortControl(props: WebEffortControlProps) {
  const location = useLocation()
  const sdk = useSDK()
  const route = createMemo(() => webComposerRoute(location.pathname, location.search))
  const owner = createMemo(() => JSON.stringify([sdk().scope, sdk().directory, props.sessionID, route()]))
  // A draft has no session ID. Key the retained portals by the complete route
  // and server ownership too, so exit animations cannot edit another draft.
  return (
    <Show when={owner()} keyed>
      {(key) => <WebEffortSurface {...props} route={route()} active={() => owner() === key} />}
    </Show>
  )
}

function WebEffortSurface(props: WebEffortControlProps & { route: string; active: () => boolean }) {
  let trigger: HTMLButtonElement | undefined
  const lifetime = { active: true }
  onCleanup(() => { lifetime.active = false })
  const active = () => lifetime.active && props.active()
  const language = useLanguage()
  const sync = useSync()
  const syncModel = useSessionModelSync(() => props.sessionID)
  const setEffort = (variant: string | undefined) => {
    if (!active() || !state.open) return
    const model = props.model.current()
    props.model.variant.set(variant)
    if (model) syncModel({ providerID: model.provider.id, id: model.id, variant })
  }
  const [state, setState] = createStore({ open: false, selectModel: false, modelOpen: false, commandOrigin: false })
  createEffect(() => {
    props.hasEffort
    const button = trigger
    const sessionID = props.sessionID
    if (!button) return
    button.dataset.composerModelSession = sessionID ?? ""
    button.dataset.composerModelRoute = props.route
    const open = (event: Event) => {
      if (!active()) return
      const surface = (event as CustomEvent<"model" | "effort">).detail
      if (surface !== "model" && surface !== "effort") return
      event.preventDefault()
      setState({ commandOrigin: true, open: surface === "effort" && props.hasEffort, selectModel: false, modelOpen: surface === "model" || !props.hasEffort })
    }
    button.addEventListener(webComposerSurfaceEvent, open)
    onCleanup(() => button.removeEventListener(webComposerSurfaceEvent, open))
  })
  const levels = createMemo(() => {
    const levels = props.model.variant.list()
    const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
    // Provider defaults can be merged ahead of custom variants. Standard effort
    // levels must still increase left to right; retain custom variant ordering.
    return levels.every(level => order.includes(level))
      ? levels.toSorted((a, b) => order.indexOf(a) - order.indexOf(b))
      : levels
  })
  const current = createMemo(() => {
    const model = props.model.current()
    return ModelEffort.displayedEffort(
      model,
      props.model.variant.current(),
      model ? sync().data.config.provider?.[model.provider.id]?.options : undefined,
    )
  })
  const defaultEffort = createMemo(() => {
    const model = props.model.current()
    return ModelEffort.displayedEffort(
      model,
      undefined,
      model ? sync().data.config.provider?.[model.provider.id]?.options : undefined,
    )
  })
  const label = (value: string | undefined) => value ?? language.t("common.default")
  const index = () => Math.max(0, levels().indexOf(current() ?? ""))
  const chinese = () => language.locale().startsWith("zh")
  const title = () => (chinese() ? "推理强度" : "Reasoning effort")
  const controlLabel = () => (chinese() ? "选择推理强度" : "Reasoning effort")
  const resetLabel = () => (chinese() ? "恢复模型默认强度" : "Reset to model default")
  const descriptionID = createUniqueId()
  const description = createMemo(() => {
    const descriptions: Record<string, [string, string]> = {
      none: ["直接响应", "Respond without extra reasoning"],
      minimal: ["轻量推理，快速响应", "Minimal reasoning, quick replies"],
      low: ["快速响应，适合简单任务", "Fast responses for simple tasks"],
      medium: ["均衡推理，兼顾速度与深度", "Balanced reasoning and speed"],
      high: ["深度推理，适合复杂任务", "Deeper reasoning for complex tasks"],
      xhigh: ["深入分析，投入更多推理", "More effort for deeper analysis"],
      max: ["极限推理，适合高难度任务", "Maximum reasoning effort"],
      ultra: ["极限推理，进行更充分的分析", "Extended reasoning for hard tasks"],
    }
    const value = descriptions[current() ?? ""]
    if (value) return value[chinese() ? 0 : 1]
    return chinese() ? "按当前档位进行推理" : "Use the selected reasoning level"
  })

  return (
    <>
      <Popover
        placement="top-end"
        gutter={8}
        modal={false}
        open={state.open}
        onOpenChange={(open) => { if (active()) setState("open", open) }}
      >
        <Show
          when={props.hasEffort}
          fallback={
            <button
              type="button"
              ref={trigger}
              data-action="prompt-model"
              class="web-effort-trigger"
              aria-haspopup="menu"
              aria-expanded={state.modelOpen}
              onClick={() => { if (active()) setState("modelOpen", !state.modelOpen) }}
            >
              <span class="web-model-name" title={props.model.current()?.name}>
                {props.model.current()?.name ?? language.t("dialog.model.select.title")}
              </span>
              <Icon name="chevron-down" size="small" />
            </button>
          }
        >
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
            <span class="web-effort-identity">
              <span class="web-model-name" title={props.model.current()?.name}>{props.model.current()?.name}</span>
              <span data-action="prompt-model-variant">{label(current())}</span>
            </span>
            <Icon name="chevron-down" size="small" />
          </Popover.Trigger>
        </Show>
        <Popover.Portal>
          <Popover.Content
            class="web-effort-popover"
            aria-label={title()}
            onCloseAutoFocus={(event) => {
              if (!active()) {
                event.preventDefault()
                return
              }
              if (!state.selectModel) {
                if (state.commandOrigin) {
                  event.preventDefault()
                  setState("commandOrigin", false)
                  props.onClose(() => active() && !state.open && !state.selectModel && !state.modelOpen)
                }
                return
              }
              event.preventDefault()
              setState("selectModel", false)
              queueMicrotask(() => {
                if (active() && !state.open && !state.modelOpen) setState("modelOpen", true)
              })
            }}
          >
            <button type="button" class="web-effort-model" onClick={() => { if (active()) setState({ open: false, selectModel: true }) }}>
              <span class="web-effort-model-identity">
                <span class="web-model-name" title={props.model.current()?.name}>{props.model.current()?.name}</span>
                <Show when={props.model.current()?.provider.name}>
                  {(provider) => <span class="web-effort-provider">{provider()}</span>}
                </Show>
              </span>
              <span class="web-effort-switch">
                <span>{chinese() ? "切换" : "Switch"}</span>
                <Icon name="chevron-right" size="small" />
              </span>
            </button>
            <div class="web-effort-divider" />
            <div class="web-effort-controls">
              <div class="web-effort-heading">
                <Popover.Title>{title()}</Popover.Title>
                <div class="web-effort-status">
                  <span>{label(current())}</span>
                  <button
                    type="button"
                    class="web-effort-reset"
                    data-modified={current() !== defaultEffort()}
                    aria-label={resetLabel()}
                    title={resetLabel()}
                    onClick={() => setEffort(undefined)}
                  >
                    <InterfaceIcon name="rotate-ccw" />
                  </button>
                </div>
              </div>
              <Show
                when={levels().length <= 5}
                fallback={
                  <div
                    class="web-effort-slider"
                    style={{
                      "--effort-progress": `${levels().length > 1 ? (index() / (levels().length - 1)) * 100 : 0}%`,
                      "--effort-level-count": levels().length,
                    }}
                  >
                    <div class="web-effort-track" />
                    <input
                      type="range"
                      min="0"
                      max={Math.max(0, levels().length - 1)}
                      step="1"
                      value={index()}
                      aria-label={controlLabel()}
                      aria-valuetext={label(current())}
                      aria-describedby={descriptionID}
                      onInput={(event) => setEffort(levels()[Number(event.currentTarget.value)])}
                    />
                    <div class="web-effort-thumb-position" aria-hidden="true">
                      <span class="web-effort-thumb" />
                    </div>
                    <div class="web-effort-ticks" aria-hidden="true">
                      <For each={levels()}>
                        {(level, i) => (
                          <span
                            data-filled={i() <= index()}
                            data-selected={level === current()}
                            style={{ left: `${(i() / (levels().length - 1)) * 100}%` }}
                          >
                            {level}
                          </span>
                        )}
                      </For>
                    </div>
                  </div>
                }
              >
                <div
                  class="web-effort-segments"
                  role="radiogroup"
                  aria-label={controlLabel()}
                  aria-describedby={descriptionID}
                  style={{ "--effort-count": levels().length, "--effort-index": index() }}
                >
                  <span class="web-effort-segment-indicator" aria-hidden="true" />
                  <For each={levels()}>
                    {(level, i) => (
                      <button
                        type="button"
                        class="web-effort-segment"
                        role="radio"
                        aria-checked={level === current()}
                        tabIndex={i() === index() ? 0 : -1}
                        onClick={() => setEffort(level)}
                        onKeyDown={(event) => {
                          if (event.altKey || event.ctrlKey || event.metaKey) return
                          const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]
                          if (!keys.includes(event.key)) return
                          event.preventDefault()
                          const next =
                            event.key === "Home"
                              ? 0
                              : event.key === "End"
                                ? levels().length - 1
                                : (i() +
                                    (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) +
                                    levels().length) %
                                  levels().length
                          setEffort(levels()[next])
                          event.currentTarget.parentElement
                            ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                            [next]?.focus()
                        }}
                      >
                        {level}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
              <For each={[current()]}>
                {() => <p class="web-effort-description" id={descriptionID}>{description()}</p>}
              </For>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
        <ModelSelectorPopoverV2
          sessionID={props.sessionID}
          model={props.model}
          anchor={() => trigger}
          open={state.modelOpen}
          onOpenChange={(open) => { if (active()) setState("modelOpen", open) }}
          onClose={(isCurrent) =>
            props.onClose(() => active() && !state.open && !state.selectModel && !state.modelOpen && (isCurrent?.() ?? true))
          }
        />
    </>
  )
}
