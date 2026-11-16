import { createEffect, createMemo, type Accessor } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import type { Session } from "@stodex-ai/sdk/v2/client"
import type { ServerCtx } from "@/context/global"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { isDefaultSessionTitle, loadWebSessionTitle, taskTitle } from "@/utils/web-session-title"

export function useWebSessionTitle(session: Accessor<Session | undefined>, context: Accessor<ServerCtx | undefined>) {
  const platform = usePlatform()
  const language = useLanguage()
  const unnamed = () => {
    const value = session()
    return isWebInterface(platform) && !!value && isDefaultSessionTitle(value.title, value.metadata?.manualTitle)
  }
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
    // The optimistic user can arrive before that prompt is readable. Recheck
    // an empty result at later durable session/message boundaries, even when
    // promotion keeps the same user ID. Token/part deltas do not change this key.
    const message = firstUser()
    const value = session()
    if (
      !message ||
      !value ||
      !title.isSuccess ||
      (title.data && !isDefaultSessionTitle(title.data)) ||
      title.isFetching
    )
      return
    const last = context()?.sync.session.data.message[value.id]?.at(-1)?.id ?? ""
    const revision = `${context()?.sdk.scope}:${value.id}:${message.id}:${last}:${value.time.updated}`
    if (refreshed === revision) return
    refreshed = revision
    void title.refetch({ cancelRefetch: false })
  })
  const resolved = createMemo(() => {
    const value = session()
    if (!value) return
    if (!unnamed()) return value.title
    if (title.data && !isDefaultSessionTitle(title.data)) return title.data
    const sync = context()?.sync.session
    // Legacy-only sessions have no V2 projection. Use their loaded history only
    // when complete, so a recent page cannot be mistaken for the original task.
    if (title.isSuccess && sync && !sync.history.loading(value.id) && !sync.history.more(value.id)) {
      const title = sync.data.message[value.id]
        ?.filter((message) => message.role === "user")
        .flatMap((message) => sync.parts(message.id))
        .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
        .map((part) => (part.type === "text" ? taskTitle(part.text) : ""))
        .find(Boolean)
      if (title) return title
    }
  })
  createEffect(() => {
    const value = resolved()
    const id = session()?.id
    if (value && id) context()?.queryClient.setQueryData(["web-session-display-title", id], value)
  })
  return createMemo(() => {
    const value = session()
    if (!value) return
    // Keep the resolved title while a connection's transcript query catches up.
    // This cache is scoped to the server and copied only by authenticated handoff.
    return (
      resolved() ??
      (isDefaultSessionTitle(
        context()?.queryClient.getQueryData<string>(["web-session-display-title", value.id]),
        value.metadata?.manualTitle,
      )
        ? undefined
        : context()?.queryClient.getQueryData<string>(["web-session-display-title", value.id])) ??
      language.t("command.session.new")
    )
  })
}
