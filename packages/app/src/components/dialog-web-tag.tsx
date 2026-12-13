import { WebLoading } from "@/components/web-loading"
import { createEffect, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { TextInputV2 } from "@stodex-ai/ui/v2/text-input-v2"
import { showToast } from "@/utils/toast"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { normalizeWebSessionTag, webSessionTag, webSessionTagMetadata } from "@/utils/web-session-tag"

export function DialogWebTag(props: {
  sdk: DirectorySDK
  sessionID: string
  current: () => boolean
  initial?: string
}) {
  const language = useLanguage()
  const modal = useDialogContext()
  const controller = new AbortController()
  const lifetime = { alive: true }
  let content: HTMLDivElement | undefined
  const [state, setState] = createStore({ name: props.initial ?? "", tag: "", confirm: "", busy: false, error: "" })
  const current = () => lifetime.alive && props.current() && modal.isOpen()
  onCleanup(() => {
    lifetime.alive = false
    controller.abort()
  })
  createEffect(() => {
    if (!props.current()) {
      controller.abort()
      modal.close()
    }
  })
  createEffect(() => {
    const confirming = !!state.confirm
    if (state.busy || !current()) return
    queueMicrotask(() => {
      if (current() && !state.busy) content?.querySelector<HTMLElement>(confirming ? "button" : "input")?.focus()
    })
  })

  const apply = async (remove = false) => {
    if (!current() || state.busy) return
    const tag = normalizeWebSessionTag(state.name)
    if (!tag) return setState("error", language.t("web.tag.required"))
    setState({ busy: true, error: "" })
    await (async () => {
      // Lightweight session lists may omit fork history. Always merge into the
      // latest full snapshot before replacing metadata through the existing API.
      const result = await props.sdk.client.session.get(
        { sessionID: props.sessionID },
        { throwOnError: true, signal: controller.signal },
      )
      if (!current()) return
      const existing = webSessionTag(result.data.metadata) ?? ""
      setState("tag", existing)
      if (remove && existing !== state.confirm) {
        setState("confirm", "")
        throw new Error(language.t("web.tag.changed"))
      }
      if (!remove && existing === tag) return setState("confirm", tag)
      await props.sdk.client.session.update(
        { sessionID: props.sessionID, metadata: webSessionTagMetadata(result.data.metadata, remove ? undefined : tag) },
        { throwOnError: true },
      )
      if (!current()) return
      showToast({ title: language.t(remove ? "web.tag.removed" : "web.tag.saved"), description: `#${tag}` })
      modal.close()
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  onMount(() => {
    if (normalizeWebSessionTag(props.initial ?? "")) return void apply()
    setState("busy", true)
    void props.sdk.client.session
      .get({ sessionID: props.sessionID }, { throwOnError: true, signal: controller.signal })
      .then(
        (result) => {
          if (current()) setState("tag", webSessionTag(result.data.metadata) ?? "")
        },
        (error: unknown) => {
          if (current()) setState("error", formatServerError(error, language.t))
        },
      )
      .finally(() => {
        if (current()) setState("busy", false)
      })
  })
  return (
    <WebCommandDialog title={language.t(state.confirm ? "web.tag.removeTitle" : "web.tag.title")}>
      <div ref={content} data-component="web-tag" class="flex flex-col gap-4">
        <p class="web-command-description">
          {language.t("web.tag.current")}: {state.tag ? `#${state.tag}` : language.t("web.tag.empty")}
        </p>
        <Show
          when={state.confirm}
          fallback={
            <form
              class="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                void apply()
              }}
            >
              <label class="flex flex-col gap-2">
                {language.t("web.tag.input")}
                <TextInputV2
                  appearance="large"
                  autofocus
                  value={state.name}
                  disabled={state.busy}
                  class="w-full"
                  onInput={(event) => setState("name", event.currentTarget.value)}
                />
              </label>
              <div class="web-command-actions">
                <ButtonV2 variant="contrast" type="submit" disabled={state.busy}>
                  {state.busy ? <WebLoading /> : language.t("web.tag.save")}
                </ButtonV2>
              </div>
            </form>
          }
        >
          <p>{language.t("web.tag.removeDescription")}</p>
          <div class="web-command-actions">
            <ButtonV2 disabled={state.busy} onClick={() => void apply(true)}>
              {state.busy ? <WebLoading /> : language.t("web.tag.remove")}
            </ButtonV2>
            <ButtonV2 variant="outline" disabled={state.busy} onClick={() => modal.close()}>
              {language.t("web.tag.keep")}
            </ButtonV2>
          </div>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
      </div>
    </WebCommandDialog>
  )
}
