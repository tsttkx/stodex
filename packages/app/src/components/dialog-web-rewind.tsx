import { WebLoading } from "@/components/web-loading"
import { createResource, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { DialogSelectionList } from "./dialog-selection-list"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"

export function DialogWebRewind(props: {
  load: () => Promise<{ id: string; text: string; created: number }[]>
  restore: (messageID: string) => Promise<void>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const [messages] = createResource(props.load)
  const [state, setState] = createStore({
    selected: undefined as { id: string; text: string; created: number } | undefined,
    busy: false,
    error: "",
  })
  const lifetime = { active: true }
  onCleanup(() => {
    lifetime.active = false
  })
  const back = () => {
    if (state.busy) return
    if (state.selected) return setState("selected", undefined)
    dialog.close()
  }
  const restore = async () => {
    const message = state.selected
    if (!message || state.busy) return
    setState({ busy: true, error: "" })
    await props
      .restore(message.id)
      .then(() => {
        if (lifetime.active) dialog.close()
      })
      .catch((reason: unknown) => {
        if (lifetime.active) setState("error", formatServerError(reason, language.t))
      })
      .finally(() => {
        if (lifetime.active) setState("busy", false)
      })
  }
  return (
    <WebCommandDialog title={language.t("web.rewind.title")}>
      <div
        data-component="web-rewind"
        data-kb-top-layer
        class="flex min-h-0 flex-1 flex-col gap-4"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          back()
        }}
      >
        <Show when={state.error || messages.error}>
          <p role="alert">{state.error || formatServerError(messages.error, language.t)}</p>
        </Show>
        <Show
          when={!messages.loading}
          fallback={
            <p>
              <WebLoading fill />
            </p>
          }
        >
          <Show
            when={state.selected}
            fallback={
              <>
                <p>{language.t("web.rewind.select")}</p>
                <DialogSelectionList
                  loadingMessage={<WebLoading />}
                  search={{ placeholder: language.t("common.search.placeholder"), autofocus: true }}
                  items={() => (messages.error ? [] : (messages() ?? []))}
                  key={(item) => item.id}
                  filterKeys={["text"]}
                  emptyMessage={language.t("web.rewind.empty")}
                  onSelect={(item) => {
                    setState({ error: "", selected: item })
                  }}
                >
                  {(item) => (
                    <div class="flex min-w-0 w-full items-center gap-3">
                      <span class="min-w-0 flex-1 truncate">{item.text}</span>
                      <time class="shrink-0 text-text-weak">{new Date(item.created).toLocaleString()}</time>
                    </div>
                  )}
                </DialogSelectionList>
                <ButtonV2 variant="ghost" onClick={() => dialog.close()}>
                  {language.t("common.cancel")}
                </ButtonV2>
              </>
            }
          >
            {(message) => (
              <>
                <p>{language.t("web.rewind.confirm")}</p>
                <blockquote class="max-h-40 overflow-auto whitespace-pre-wrap border-l-2 border-border-base pl-3">
                  {message().text}
                </blockquote>
                <p>{language.t("web.rewind.codeUnchanged")}</p>
                <div class="flex gap-2">
                  <ButtonV2
                    ref={(element: HTMLButtonElement) =>
                      queueMicrotask(() => {
                        if (lifetime.active && element.isConnected) element.focus()
                      })
                    }
                    disabled={state.busy}
                    onClick={() => void restore()}
                  >
                    {state.busy ? <WebLoading /> : language.t("web.rewind.restore")}
                  </ButtonV2>
                  <ButtonV2 variant="outline" disabled={state.busy} onClick={back}>
                    {language.t("common.goBack")}
                  </ButtonV2>
                </div>
              </>
            )}
          </Show>
        </Show>
      </div>
    </WebCommandDialog>
  )
}
