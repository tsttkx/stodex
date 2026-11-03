import { useParams, useSearchParams } from "@solidjs/router"
import { createMemo } from "solid-js"
import { useLayout } from "@/context/layout"
import { SessionRouteKey, SessionStateKey } from "@/utils/server-scope"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { uuid } from "@/utils/uuid"

export const useSessionKey = () => {
  const params = useParams()
  const [search] = useSearchParams<{ draftId?: string }>()
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const scope = createMemo(() => serverSDK().scope)
  const directory = createMemo(() => base64Encode(sdk().directory))
  const workspaceKey = createMemo(() => SessionStateKey.from(scope(), SessionRouteKey.fromRoute(directory())))
  const sessionKey = createMemo(() => SessionStateKey.from(scope(), SessionRouteKey.fromRoute(directory(), params.id ?? search.draftId)))
  return { params, sessionKey, workspaceKey }
}

export const useSessionLayout = () => {
  const layout = useLayout()
  const { params, sessionKey, workspaceKey } = useSessionKey()
  const tabs = createMemo(() => layout.tabs(sessionKey))
  const view = createMemo(() => layout.view(sessionKey))
  return {
    params,
    sessionKey,
    workspaceKey,
    tabs,
    view,
    openBrowserTab() {
      const tab = `browser:${uuid()}`
      tabs().open(tab)
      view().reviewPanel.open()
      queueMicrotask(() => tabs().setActive(tab))
    },
  }
}
