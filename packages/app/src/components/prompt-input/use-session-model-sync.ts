import { onCleanup } from "solid-js"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { formatServerError } from "@/utils/server-errors"
import { showToast } from "@/utils/toast"
import { webSessionRuntime } from "@/utils/web-session-runtime"

export function useSessionModelSync(sessionID: () => string | undefined) {
  const sdk = useSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const lifetime = { active: true, selection: 0 }
  onCleanup(() => { lifetime.active = false })

  return (model: { providerID: string; id: string; variant?: string }) => {
    const id = sessionID()
    if (!id || !isWebInterface(platform)) return
    const client = sdk()
    const selection = ++lifetime.selection
    // The UI has already changed. Serialize saves without replaying an older
    // selection when its response arrives, including after switching sessions.
    void webSessionRuntime(client.client, client.scope)
      .switchModel({ sessionID: id, model }, async () => {})
      .catch((error: unknown) => {
        if (!lifetime.active || lifetime.selection !== selection || sessionID() !== id || sdk().scope !== client.scope) return
        showToast({
          title: language.t("common.requestFailed"),
          description: formatServerError(error, language.t, language.t("common.requestFailed")),
          variant: "error",
        })
      })
  }
}
