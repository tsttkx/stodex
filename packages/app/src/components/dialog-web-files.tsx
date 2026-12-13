import { WebLoading } from "@/components/web-loading"
import { createEffect, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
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
    <WebCommandDialog title={language.t("web.files.title")}>
      <div data-component="web-files" class="space-y-3">
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <ButtonV2 variant="outline" onClick={() => void read()}>
            {language.t("web.settings.retry")}
          </ButtonV2>
        </Show>
        <Show when={!state.loading && !state.error}>
          <Show when={state.files.length} fallback={<p class="web-command-description">{language.t("web.files.empty")}</p>}>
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
    </WebCommandDialog>
  )
}
