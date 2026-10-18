import { useLanguage } from "@/context/language"
import { Show } from "solid-js"
import { Portal } from "solid-js/web"
import { useServerSDK } from "@/context/server-sdk"
import { useTitlebarRightMount } from "./titlebar"

export function WebConnectionStatus() {
  const language = useLanguage()
  const sdk = useServerSDK()
  const mount = useTitlebarRightMount()
  const label = () =>
    sdk().connection() === "connected"
      ? language.t("web.connection.connected")
      : sdk().connection() === "connecting"
        ? language.t("web.connection.connecting")
        : language.t("web.connection.disconnected")
  return (
    <Show when={mount()}>
      {(element) => (
        <Portal mount={element()}>
          <span
            class="web-connection-status"
            data-state={sdk().connection()}
            role="status"
            title={`${label()} · ${sdk().url}`}
          >
            <span aria-hidden="true">●</span> {label()}
            <span class="web-connection-address">{new URL(sdk().url).host}</span>
          </span>
        </Portal>
      )}
    </Show>
  )
}
