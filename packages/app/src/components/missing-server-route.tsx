import { Show } from "solid-js"
import { A, useNavigate } from "@solidjs/router"
import { useLanguage } from "@/context/language"
import type { ServerConnection } from "@/context/server"
import { isHttpServerKey } from "@/utils/session-route"
import { ServerConnectionForm, useServerManagementController } from "./dialog-select-server"

export default function MissingServerRoute(props: { serverKey?: ServerConnection.Key }) {
  const language = useLanguage()
  return (
    <section data-component="missing-server-route" class="mx-auto flex w-full max-w-lg flex-col gap-4 p-6">
      <h1 class="text-16-medium">{language.t("dialog.server.add.title")}</h1>
      <Show
        when={isHttpServerKey(props.serverKey) && props.serverKey}
        fallback={<p role="alert">{language.t("web.serverRoute.invalid")}</p>}
      >
        {(key) => <ConnectTargetServer serverKey={key()} />}
      </Show>
      <A href="/" class="text-14-regular underline">
        {language.t("web.serverRoute.home")}
      </A>
    </section>
  )
}

function ConnectTargetServer(props: { serverKey: ServerConnection.Key }) {
  const language = useLanguage()
  const navigate = useNavigate()
  const controller = useServerManagementController({ navigateOnAdd: false })
  controller.startAdd()
  controller.handleFormChange()(props.serverKey)
  return (
    <>
      <p class="text-14-regular">{language.t("web.serverRoute.register")}</p>
      <code class="break-all text-12-regular">{props.serverKey}</code>
      <ServerConnectionForm controller={controller} lockedURL onBack={() => navigate("/")} />
    </>
  )
}
