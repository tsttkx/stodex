import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { webHookContent, webHookEvents, type WebHook } from "@/utils/web-hooks"

export function DialogWebHooks(props: { sdk: DirectorySDK; current?: () => boolean }) {
  const sdk = props.sdk
  const language = useLanguage()
  const modal = useDialogContext()
  const controller = new AbortController()
  const [state, setState] = createStore({
    loading: true,
    error: "",
    hooks: [] as WebHook[],
    disabled: false,
    event: undefined as WebHook["event"] | undefined,
    matcher: undefined as string | undefined,
    selected: undefined as WebHook | undefined,
  })
  let content: HTMLDivElement | undefined
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (props.current?.() === false || !modal.isOpen()) controller.abort()
    if (props.current?.() === false && modal.isOpen()) modal.close()
  })
  const current = () => !controller.signal.aborted && props.current?.() !== false
  const read = async () => {
    if (!current()) return
    setState({ loading: true, error: "" })
    const options = { signal: controller.signal, throwOnError: true as const }
    await sdk.client.webHooks.list({}, options).then(
      (result) => {
        if (current()) setState({ hooks: [...result.data.hooks], disabled: result.data.disabled })
      },
      (error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      },
    )
    if (current()) setState("loading", false)
  }
  onMount(() => void read())
  createEffect(() => {
    state.event
    state.matcher
    state.selected
    state.loading
    queueMicrotask(() => {
      if (current())
        (
          content?.querySelector<HTMLElement>("[data-hook-choice]") ??
          content?.querySelector<HTMLElement>("button") ??
          content
        )?.focus()
    })
  })
  const back = () => {
    if (state.selected) return setState("selected", undefined)
    if (state.matcher !== undefined) return setState("matcher", undefined)
    if (state.event) return setState("event", undefined)
    modal.close()
  }
  const matches = createMemo(() => state.hooks.filter((hook) => hook.event === state.event))
  const matchers = createMemo(() =>
    [...new Set(matches().map((hook) => hook.matcher))].sort((left, right) => {
      const sources = [...new Set(state.hooks.map((hook) => hook.path ?? hook.source))]
      const priority = (matcher: string) =>
        Math.min(
          ...matches()
            .filter((hook) => hook.matcher === matcher)
            .map((hook) => sources.indexOf(hook.path ?? hook.source)),
        )
      return priority(left) - priority(right) || left.localeCompare(right)
    }),
  )
  const hooks = createMemo(() =>
    matches().filter((hook) => state.matcher === undefined || hook.matcher === state.matcher),
  )
  const listing = () => state.event && (!webHookEvents[state.event] || state.matcher !== undefined)
  const source = (hook: WebHook) => hook.path ?? language.t("web.hooks.inline")
  const row =
    "w-full rounded-md px-3 py-2 text-left hover:bg-surface-base-hover focus-visible:outline-2 focus-visible:outline-text-interactive-base break-all"
  return (
    <Dialog title={language.t("web.hooks.title")}>
      <div
        ref={content}
        tabindex={-1}
        data-component="web-hooks"
        data-kb-top-layer
        class="p-4 space-y-3 max-h-[70vh] overflow-y-auto text-14-regular"
        onKeyDown={(event) => {
          if (event.isComposing) return
          if (event.key === "Escape" || event.key === "ArrowLeft") {
            event.preventDefault()
            event.stopPropagation()
            back()
            return
          }
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && event.target instanceof HTMLButtonElement) {
            const buttons = Array.from(content?.querySelectorAll<HTMLButtonElement>("[data-hook-choice]") ?? [])
            const index = buttons.indexOf(event.target)
            if (index < 0 || !buttons.length) return
            event.preventDefault()
            buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus()
          }
        }}
      >
        <Show when={state.event}>
          <button type="button" onClick={back} data-action="hooks-back">
            {language.t("common.goBack")}
          </button>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <button type="button" onClick={() => void read()}>
            {language.t("web.settings.retry")}
          </button>
        </Show>
        <Show when={!state.loading && !state.error}>
          <p class="text-text-weak">{language.t("web.hooks.readonly")}</p>
          <Show when={state.disabled}>
            <p role="status">{language.t("web.hooks.disabled")}</p>
          </Show>
          <Show when={!state.disabled}>
            <Show when={!state.event}>
              <Show when={!state.hooks.length}>
                <p>{language.t("web.hooks.empty")}</p>
              </Show>
              <For each={Object.keys(webHookEvents) as WebHook["event"][]}>
                {(event) => (
                  <button type="button" class={row} data-hook-choice onClick={() => setState("event", event)}>
                    {event} ({state.hooks.filter((hook) => hook.event === event).length})
                  </button>
                )}
              </For>
            </Show>
            <Show when={state.event && !state.selected}>
              <h3 class="font-medium">{state.event}</h3>
              <Show when={!matches().length}>
                <p>{language.t("web.hooks.empty")}</p>
              </Show>
              <Show when={!listing()}>
                <For each={matchers()}>
                  {(matcher) => (
                    <button type="button" class={row} data-hook-choice onClick={() => setState("matcher", matcher)}>
                      {matcher || language.t("web.hooks.all")}
                    </button>
                  )}
                </For>
              </Show>
              <Show when={listing()}>
                <For each={hooks()}>
                  {(hook) => (
                    <button type="button" class={row} data-hook-choice onClick={() => setState("selected", hook)}>
                      <span class="font-medium">{hook.config.type}</span>: {webHookContent(hook)}{" "}
                      <span class="text-text-weak">({source(hook)})</span>
                    </button>
                  )}
                </For>
              </Show>
            </Show>
            <Show when={state.selected}>
              {(hook) => (
                <section class="space-y-2" data-component="web-hook-detail">
                  <p>
                    {language.t("web.hooks.event")}: {hook().event}
                  </p>
                  <Show when={webHookEvents[hook().event]}>
                    <p>
                      {language.t("web.hooks.matcher")}: {hook().matcher || language.t("web.hooks.all")}
                    </p>
                  </Show>
                  <p>
                    {language.t("web.hooks.type")}: {hook().config.type}
                  </p>
                  <p class="break-all">
                    {language.t("web.hooks.source")}: {source(hook())}
                  </p>
                  <pre class="whitespace-pre-wrap break-all rounded-md bg-background-stronger p-3" data-scrollable>
                    {JSON.stringify(hook().config, null, 2)}
                  </pre>
                </section>
              )}
            </Show>
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
