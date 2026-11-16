import { WebLoading } from "@/components/web-loading"
import { createEffect, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { loadWebContextFiles } from "@/utils/web-context-files"

export function DialogWebFiles(props: { sdk: DirectorySDK; sessionID?: string; current?: () => boolean }) {
  const sdk = props.sdk
  const sessionID = props.sessionID
  const language = useLanguage()
  const modal = useDialogContext()
  const controller = new AbortController()
  const [state, setState] = createStore({ loading: true, error: "", files: [] as string[] })
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (props.current?.() === false || !modal.isOpen()) controller.abort()
    if (props.current?.() === false && modal.isOpen()) modal.close()
  })
  const current = () => !controller.signal.aborted && props.current?.() !== false
  const read = async () => {
    if (!current()) return
    setState({ loading: true, error: "" })
    await (sessionID ? loadWebContextFiles(sdk.client, sessionID, controller.signal) : Promise.resolve([])).then(
      (files) => {
        if (current()) setState("files", files)
      },
      (error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      },
    )
    if (current()) setState("loading", false)
  }
  onMount(() => void read())
  return (
    <Dialog title={language.t("web.files.title")}>
      <div data-component="web-files" class="p-4 space-y-3 max-h-[70vh] overflow-y-auto text-14-regular">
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
          <Show when={state.files.length} fallback={<p>{language.t("web.files.empty")}</p>}>
            <ul class="space-y-2">
              <For each={state.files}>
                {(file) => (
                  <li class="break-all">
                    <code>{file}</code>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
