import { WebLoading } from "@/components/web-loading"
import { createEffect, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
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
    <Dialog title={language.t(state.confirm ? "web.tag.removeTitle" : "web.tag.title")}>
      <div ref={content} data-component="web-tag" class="flex flex-col gap-4 px-5 pb-5">
        <p>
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
              <label>
                {language.t("web.tag.input")}
                <input
                  autofocus
                  value={state.name}
                  disabled={state.busy}
                  class="block w-full rounded-md border border-border-base px-3 py-2"
                  onInput={(event) => setState("name", event.currentTarget.value)}
                />
              </label>
              <Button type="submit" disabled={state.busy}>
                {state.busy ? <WebLoading /> : language.t("web.tag.save")}
              </Button>
            </form>
          }
        >
          <p>{language.t("web.tag.removeDescription")}</p>
          <div class="flex gap-2">
            <Button disabled={state.busy} onClick={() => void apply(true)}>
              {state.busy ? <WebLoading /> : language.t("web.tag.remove")}
            </Button>
            <Button variant="secondary" disabled={state.busy} onClick={() => modal.close()}>
              {language.t("web.tag.keep")}
            </Button>
          </div>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
      </div>
    </Dialog>
  )
}
