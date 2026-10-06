import { createEffect, createMemo, type Accessor } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import type { Session } from "@stodex-ai/sdk/v2/client"
import type { ServerCtx } from "@/context/global"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { isDefaultSessionTitle, loadWebSessionTitle, taskTitle } from "@/utils/web-session-title"

export function useWebSessionTitle(session: Accessor<Session | undefined>, context: Accessor<ServerCtx | undefined>) {
  const platform = usePlatform()
  const language = useLanguage()
  const unnamed = () => platform.platform === "web" && !!session() && isDefaultSessionTitle(session()?.title)
  const title = useQuery(() => ({
    queryKey: [context()?.sdk.scope, "web-session-title", session()?.id],
    enabled: unnamed() && !!context(),
    staleTime: Infinity,
    retry: false,
    queryFn: () => loadWebSessionTitle(context()!.sdk.client, session()!),
  }))
  const firstUser = createMemo(() => {
    const value = session()
    if (!unnamed() || !value) return
    return context()?.sync.session.data.message[value.id]?.find((message) => message.role === "user")
  })
  let refreshed = ""
  createEffect(() => {
    // An empty draft can be inspected before its first durable prompt arrives.
    // Refresh that empty result once the transcript receives a user message.
    const message = firstUser()
    if (!message || !title.isSuccess || title.data || title.isFetching || refreshed === message.id) return
    refreshed = message.id
    void title.refetch()
  })
  return createMemo(() => {
    const value = session()
    if (!value) return
    if (!unnamed()) return value.title
    if (title.data) return title.data
    const sync = context()?.sync.session
    // Legacy-only sessions have no V2 projection. Use their loaded history only
    // when complete, so a recent page cannot be mistaken for the original task.
    if (title.isSuccess && sync && !sync.history.loading(value.id) && !sync.history.more(value.id)) {
      const message = firstUser()
      const text = message && sync.parts(message.id).find((part) => part.type === "text" && !part.synthetic)
      if (text?.type === "text" && text.text.trim()) return taskTitle(text.text)
    }
    return language.t("command.session.new")
  })
}
