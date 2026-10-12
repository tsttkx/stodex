import { createEffect, createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useInfiniteQuery } from "@tanstack/solid-query"
import { useDialogContext } from "@kobalte/core/dialog"
import { useNavigate } from "@solidjs/router"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { sessionHref } from "@/utils/session-route"
import { sessionTitle } from "@/utils/session-title"
import { formatServerError } from "@/utils/server-errors"
import { loadHistoryPage } from "./web-session-history"

export function DialogWebSessionSearch(props: { connection: ServerConnection.Any; current: () => boolean }) {
  const language = useLanguage()
  const modal = useDialogContext()
  const navigate = useNavigate()
  const tabs = useTabs()
  const context = useGlobal().ensureServerCtx(props.connection)
  const server = ServerConnection.key(props.connection)
  const [state, setState] = createStore({ text: "", query: "" })
  let results!: HTMLDivElement
  createEffect(() => {
    if (!props.current()) modal.close()
  })
  createEffect(() => {
    const value = state.text.trim()
    const timer = setTimeout(() => setState("query", value), 180)
    onCleanup(() => clearTimeout(timer))
  })
  const history = useInfiniteQuery(() => {
    const query = state.query
    return {
      queryKey: ["web-session-search", server, context.sdk.scope, query],
      enabled: props.current(),
      initialPageParam: undefined as { cursor: number; cursorID?: string } | undefined,
      queryFn: ({ pageParam, signal }) => loadHistoryPage(context.sdk.client, undefined, pageParam, signal, query),
      getNextPageParam: (page) => page.next,
      retry: false,
    }
  })
  const sessions = createMemo(() =>
    [
      ...new Map(history.data?.pages.flatMap((page) => page.sessions).map((session) => [session.id, session])).values(),
    ].filter((session) => !session.parentID && !session.time.archived),
  )
  return (
    <Dialog title={language.t("home.sessions.search.placeholder")}>
      <div class="web-chat-search" data-component="web-chat-search">
        <div class="web-chat-search-input">
          <Icon name="magnifying-glass" />
          <input
            autofocus
            type="search"
            aria-label={language.t("home.sessions.search.placeholder")}
            placeholder={language.t("home.sessions.search.placeholder")}
            value={state.text}
            onInput={(event) => setState("text", event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing || state.query !== state.text.trim()) return
              if (event.key === "ArrowDown") {
                event.preventDefault()
                results.querySelector<HTMLAnchorElement>("a")?.focus()
              }
              if (event.key === "Enter") {
                event.preventDefault()
                results.querySelector<HTMLAnchorElement>("a")?.click()
              }
            }}
          />
        </div>
        <div ref={results} class="web-chat-search-results" aria-busy={history.isFetching}>
          <Show when={history.isLoading || state.query !== state.text.trim()}>
            <p role="status">{language.t("common.loading")}</p>
          </Show>
          <Show when={state.query === state.text.trim()}>
            <For each={sessions()}>
              {(session) => (
                <a
                  href={sessionHref(server, session.id)}
                  onClick={(event) => {
                    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                    event.preventDefault()
                    context.projects.open(session.directory)
                    context.projects.touch(session.directory)
                    tabs.addSessionTab({ server, sessionId: session.id })
                    navigate(sessionHref(server, session.id))
                    modal.close()
                  }}
                >
                  <Icon name="edit" />
                  <span>
                    <strong>{sessionTitle(session.title) || language.t("command.session.new")}</strong>
                    <small>{session.directory}</small>
                  </span>
                </a>
              )}
            </For>
          </Show>
          <Show
            when={state.query === state.text.trim() && !history.isLoading && !history.isError && !sessions().length}
          >
            <p role="status">
              {state.query
                ? language.t("home.sessions.search.noResults", { query: state.query })
                : language.t("home.sessions.empty")}
            </p>
          </Show>
          <Show when={history.isError}>
            <p role="alert">{formatServerError(history.error, language.t)}</p>
            <button type="button" onClick={() => void history.refetch()}>
              {language.t("web.settings.retry")}
            </button>
          </Show>
          <Show when={state.query === state.text.trim() && history.hasNextPage}>
            <button type="button" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
              {language.t(history.isFetchingNextPage ? "common.loading" : "common.loadMore")}
            </button>
          </Show>
        </div>
      </div>
    </Dialog>
  )
}
