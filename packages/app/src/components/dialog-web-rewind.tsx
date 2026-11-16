import { WebLoading } from "@/components/web-loading"
import { createResource, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { List } from "@stodex-ai/ui/list"
import { Button } from "@stodex-ai/ui/button"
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
    <Dialog title={language.t("web.rewind.title")}>
      <div
        data-component="web-rewind"
        data-kb-top-layer
        class="flex min-h-0 flex-1 flex-col gap-4 px-5 pb-5"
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
                <List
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
                </List>
                <Button variant="ghost" onClick={() => dialog.close()}>
                  {language.t("common.cancel")}
                </Button>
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
                  <Button
                    ref={(element: HTMLButtonElement) =>
                      queueMicrotask(() => {
                        if (lifetime.active && element.isConnected) element.focus()
                      })
                    }
                    disabled={state.busy}
                    onClick={() => void restore()}
                  >
                    {state.busy ? <WebLoading /> : language.t("web.rewind.restore")}
                  </Button>
                  <Button variant="secondary" disabled={state.busy} onClick={back}>
                    {language.t("common.goBack")}
                  </Button>
                </div>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
