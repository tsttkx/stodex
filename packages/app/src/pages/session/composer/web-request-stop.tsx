import { onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useParams } from "@solidjs/router"
import { Button } from "@stodex-ai/ui/button"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { ComposerPermissionControl } from "@/components/prompt-input/composer-permission-control"
import { ScopedKey } from "@/utils/server-scope"
import { showToast } from "@/utils/toast"
import { webSessionRuntime } from "@/utils/web-session-runtime"

export function WebRequestStop(props: { workflowRequest?: string }) {
  const params = useParams()
  const sdk = useSDK()
  const language = useLanguage()
  const [store, setStore] = createStore({ stopping: undefined as string | undefined })
  const owner = () => ScopedKey.from(sdk().scope, params.id ?? "")
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const stop = async () => {
    const sessionID = params.id
    if (!sessionID || store.stopping === owner()) return
    const target = sdk()
    const key = owner()
    setStore("stopping", key)
    await webSessionRuntime(target.client, target.scope)
      .interrupt(sessionID)
      .catch((error: unknown) => {
        if (disposed || owner() !== key) return
        const data = error && typeof error === "object" && "data" in error ? error.data : undefined
        const description =
          data && typeof data === "object" && "message" in data && typeof data.message === "string"
            ? data.message
            : error && typeof error === "object" && "message" in error && typeof error.message === "string"
              ? error.message
              : language.t("common.requestFailed")
        showToast({ title: language.t("common.requestFailed"), description, variant: "error" })
      })
      .finally(() => {
        if (!disposed && store.stopping === key) setStore("stopping", undefined)
      })
  }

  return (
    <div data-component="web-request-stop" class="flex items-center justify-end gap-2 py-2">
      <Show when={props.workflowRequest && props.workflowRequest === params.id}>
        <div class="mr-auto"><ComposerPermissionControl sessionID={params.id} /></div>
      </Show>
      <Button
        type="button"
        variant="secondary"
        size="normal"
        data-action="pending-request-stop"
        disabled={store.stopping === owner()}
        aria-busy={store.stopping === owner()}
        onClick={() => void stop()}
      >
        {language.t("prompt.action.stop")}
      </Button>
    </div>
  )
}
