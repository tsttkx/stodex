import { For, Show, createEffect, createMemo, onCleanup, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Popover } from "@stodex-ai/ui/popover"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import type { ContextData } from "@stodex-ai/schema/context-report"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatContextTokens } from "@/utils/web-context-format"
import { formatServerError } from "@/utils/server-errors"
import { contextComposition } from "@/utils/web-context-composition"
import "./web-context-popover.css"

export function WebContextPopover(props: { sdk: DirectorySDK; sessionID: string; icon: JSX.Element }) {
  const language = useLanguage()
  const [state, setState] = createStore({
    open: false,
    loading: false,
    error: "",
    data: undefined as ContextData | undefined,
  })
  const owner = () => `${props.sdk.scope}:${props.sessionID}`
  createEffect(() => {
    owner()
    setState({ open: false, data: undefined, error: "" })
  })
  createEffect(() => {
    if (!state.open) return
    const sdk = props.sdk
    const sessionID = props.sessionID
    const controller = new AbortController()
    setState({ loading: true, error: "", data: undefined })
    onCleanup(() => controller.abort())
    void sdk.client.webSession.context({ sessionID }, { signal: controller.signal, throwOnError: true }).then(
      (result) => {
        if (!controller.signal.aborted) setState({ data: result.data, loading: false })
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setState({ loading: false, error: formatServerError(error, language.t, language.t("common.requestFailed")) })
      },
    )
  })
  const rows = createMemo(() => (state.data ? contextComposition(state.data) : []))
  const percent = () =>
    state.data && state.data.rawMaxTokens > 0
      ? ((state.data.totalTokens / state.data.rawMaxTokens) * 100).toFixed(1) + "%"
      : "—"
  return (
    <Popover
      open={state.open}
      onOpenChange={(open) => setState("open", open)}
      placement="top-end"
      getAnchorRect={(anchor) => {
        if (!anchor) return
        const rect = anchor.getBoundingClientRect()
        return {
          x: rect.x,
          y: anchor.closest("form")?.getBoundingClientRect().top ?? rect.y,
          width: rect.width,
          height: 0,
        }
      }}
      gutter={10}
      title={language.t("web.context.usage")}
      class="web-context-popover"
      triggerAs={IconButtonV2}
      triggerProps={{
        type: "button",
        variant: "ghost-muted",
        size: "large",
        icon: props.icon,
        "aria-label": language.t("context.usage.view"),
      }}
    >
      <Show when={state.loading}>
        <div class="web-context-loading" role="status" aria-label={language.t("common.loading")}>
          <span class="web-loading-ring" aria-hidden="true" />
        </div>
      </Show>
      <Show when={state.error}>
        <p class="web-context-error" role="alert">
          {state.error}
        </p>
      </Show>
      <Show when={state.data}>
        {(data) => (
          <>
            <div class="web-context-total">
              <strong>
                {!data().apiUsage || data().previousUsageModel ? "≈ " : ""}
                {percent()}
              </strong>
              <span>
                {language.t("web.context.used")} {formatContextTokens(data().totalTokens)}
                <span class="web-context-separator"> / </span>
                {formatContextTokens(data().rawMaxTokens > 0 ? data().rawMaxTokens : undefined)}
              </span>
            </div>
            <div
              class="web-context-bar"
              role="meter"
              aria-label={language.t("web.context.usage")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={
                data().rawMaxTokens > 0
                  ? Math.min(100, Math.max(0, (data().totalTokens / data().rawMaxTokens) * 100))
                  : undefined
              }
            >
              <For each={rows()}>
                {(row) => <span style={{ "background-color": row.color, width: `${row.width}%` }} />}
              </For>
            </div>
            <dl class="web-context-categories">
              <For each={rows()}>
                {(row) => (
                  <div data-context-category={row.key}>
                    <dt>
                      <i style={{ "background-color": row.color }} />
                      {language.t(row.label)}
                    </dt>
                    <dd>
                      {data().rawMaxTokens > 0 ? `${((row.tokens / data().rawMaxTokens) * 100).toFixed(1)}%` : "—"}
                    </dd>
                  </div>
                )}
              </For>
            </dl>
            <p class="web-context-note">{language.t("web.context.estimated")}</p>
          </>
        )}
      </Show>
    </Popover>
  )
}
