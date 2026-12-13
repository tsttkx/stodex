import { createEffect, createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useInfiniteQuery, useQuery } from "@tanstack/solid-query"
import { useDialogContext } from "@kobalte/core/dialog"
import { useNavigate, useSearchParams } from "@solidjs/router"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { DialogV2, DialogBody, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { Icon } from "@stodex-ai/ui/icon"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { useCommand } from "@/context/command"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { createPathHelpers } from "@/context/file/path"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { SessionRouteKey, SessionStateKey } from "@/utils/server-scope"
import { sessionHref } from "@/utils/session-route"
import { sessionTitle } from "@/utils/session-title"
import { formatServerError } from "@/utils/server-errors"
import { localFileLink } from "@/utils/web-file-link"
import { webSessionDeliverables } from "@/utils/web-session-deliverables"
import { loadHistoryPage } from "./web-session-history"
import { personalLibraryQuery } from "./workbench/personal-library"
import "./dialog-web-session-search.css"

const categories = ["all", "actions", "chats", "spaces", "files", "text"] as const
type Category = (typeof categories)[number]
type Entry = {
  id: string
  title: string
  kind: Exclude<Category, "all">
  detail?: string
  shortcut?: string
  path?: string
  sessionID?: string
  directory?: string
  command?: string
  data?: string
  workbenchItem?: string
}

export function DialogWebSessionSearch(props: {
  connection: ServerConnection.Any
  current: () => boolean
  directory?: string
  sessionID?: string
  draftID?: string
  openDirectory: () => void
}) {
  const language = useLanguage()
  const modal = useDialogContext()
  const navigate = useNavigate()
  const [, setSearchParams] = useSearchParams()
  const tabs = useTabs()
  const layout = useLayout()
  const command = useCommand()
  const context = useGlobal().ensureServerCtx(props.connection)
  const server = ServerConnection.key(props.connection)
  const client = props.directory
    ? context.sdk.createClient({ directory: props.directory, throwOnError: true })
    : undefined
  const [state, setState] = createStore({
    text: "",
    query: "",
    archived: false,
    category: "all" as Category,
    active: "",
  })
  let results!: HTMLDivElement
  const label = (category: Category) => language.t(`web.search.${category}`)
  const searchingChats = () => state.category === "all" || state.category === "chats"
  const searchingSpaces = () => state.category === "all" || state.category === "spaces"
  const archived = () => state.category === "chats" && state.archived
  const settled = () => state.query === state.text.trim()
  createEffect(() => {
    if (!props.current()) modal.close()
  })
  createEffect(() => {
    const value = state.text.trim()
    const timer = setTimeout(() => setState("query", value), 180)
    onCleanup(() => clearTimeout(timer))
  })
  const history = useInfiniteQuery(() => ({
    queryKey: ["web-session-search", server, context.sdk.scope, props.directory, state.query, archived()],
    enabled: props.current() && searchingChats(),
    initialPageParam: undefined as { cursor: number; cursorID?: string } | undefined,
    queryFn: ({ pageParam, signal }) =>
      loadHistoryPage(context.sdk.client, props.directory, pageParam, signal, state.query, archived()),
    getNextPageParam: (page) => page.next,
    refetchOnMount: "always",
    retry: false,
  }))
  const sessions = createMemo(() =>
    [
      ...new Map(history.data?.pages.flatMap((page) => page.sessions).map((session) => [session.id, session])).values(),
    ].filter((session) => !session.parentID && !!session.time.archived === archived()),
  )
  createEffect(() => {
    // Compatibility servers can return active chats on an archived page.
    if (archived() && !sessions().length && history.hasNextPage && !history.isFetching && !history.isError)
      void history.fetchNextPage()
  })
  const files = useQuery(() => ({
    queryKey: ["web-search-files", context.sdk.scope, props.directory, state.query],
    enabled:
      !!client &&
      props.current() &&
      (state.category === "all" || state.category === "files") &&
      state.query.length >= 2,
    queryFn: async ({ signal }) =>
      (await client!.find.files({ query: state.query, dirs: "false", limit: 40 }, { signal })).data ?? [],
    staleTime: 30000,
    retry: false,
  }))
  const text = useQuery(() => ({
    queryKey: ["web-search-text", context.sdk.scope, props.directory, state.query],
    enabled: !!client && props.current() && state.category === "text" && state.query.length >= 2,
    queryFn: async ({ signal }) =>
      (await client!.find.text({ pattern: state.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") }, { signal })).data ?? [],
    staleTime: 30000,
    retry: false,
  }))
  const libraryRoot = useQuery(() => ({ ...personalLibraryQuery(context.sdk), enabled: props.current() && searchingSpaces() }))
  const library = useInfiniteQuery(() => ({
    queryKey: [context.sdk.scope, libraryRoot.data, "web-workbench"],
    enabled: !!libraryRoot.data && props.current() && searchingSpaces(),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const result = await context.sdk.createClient({ directory: libraryRoot.data }).workbench.list(
        { cursor: pageParam }, { signal, throwOnError: true },
      )
      if (!Array.isArray(result.data?.items) || result.data.items.some((item) => !item || typeof item.kind !== "string"))
        throw new Error(language.t("web.search.libraryUnavailable"))
      return result.data
    },
    getNextPageParam: (page) => page.cursor,
    refetchOnMount: "always",
    retry: false,
  }))
  // Search uses the loaded conversation, without fetching historical transcripts
  // or reprocessing the active stream on every token.
  const parts = props.sessionID
    ? (context.sync.session.data.message[props.sessionID] ?? []).flatMap((message) =>
        context.sync.session.parts(message.id),
      )
    : []
  const resources: Entry[] = props.directory
    ? [
        ...new Map(
          [
            ...webSessionDeliverables(parts, props.directory).files,
            ...parts.flatMap((part) => {
              if (part.type !== "file") return []
              const path = localFileLink(
                part.source && "path" in part.source ? part.source.path : part.url,
                props.directory!,
              )
              return path ? [{ path, name: part.filename?.split(/[\\/]/).at(-1) ?? path.split("/").at(-1)! }] : []
            }),
          ].map((file) => [file.path, file]),
        ).values(),
      ].map((file) => ({
        id: `space:${file.path}`,
        kind: "spaces",
        title: file.name,
        path: file.path,
        data: "data" in file && typeof file.data === "string" ? file.data : undefined,
      }))
    : []
  const actions = createMemo<Entry[]>(() => [
    {
      id: "action:tab.new",
      kind: "actions",
      title: language.t("web.search.newChat"),
      command: "tab.new",
      shortcut: command.keybind("session.new") || command.keybind("tab.new"),
    },
    {
      id: "action:project.open",
      kind: "actions",
      title: language.t("web.search.openFolder"),
      command: "project.open",
      shortcut: command.keybind("project.open"),
    },
  ])
  const groups = createMemo(() => {
    const query = state.query.toLocaleLowerCase()
    const matches = (item: Entry) =>
      !query || `${item.title} ${item.detail ?? ""} ${item.path ?? ""}`.toLocaleLowerCase().includes(query)
    const chats: Entry[] = sessions().map((session) => ({
      id: `chat:${session.id}`,
      kind: "chats",
      title: sessionTitle(session.title) || language.t("command.session.new"),
      detail:
        session.directory
          .replace(/[\\/]$/, "")
          .split(/[\\/]/)
          .at(-1) || session.directory,
      directory: session.directory,
      sessionID: session.id,
    }))
    const found: Entry[] = (files.data ?? []).map((path) => ({
      id: `file:${path}`,
      kind: "files",
      title: path.split(/[\\/]/).at(-1) ?? path,
      detail: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined,
      path,
    }))
    const lines: Entry[] = (text.data ?? []).slice(0, 40).map((match) => ({
      id: `text:${match.path.text}:${match.line_number}`,
      kind: "text",
      title: match.lines.text.trim(),
      detail: `${match.path.text}:${match.line_number}`,
      path: match.path.text,
    }))
    const saved: Entry[] = (library.data?.pages.flatMap((page) => page.items) ?? [])
      .filter((item) => item.kind === "page" || item.kind === "file" || item.kind === "folder" || item.kind === "space")
      .map((item) => ({
        id: `workbench:${item.id}`,
        kind: "spaces",
        title: item.title,
        detail: item.description,
        path: item.path,
        workbenchItem: item.id,
      }))
    const paths = new Set(saved.flatMap((item) => (item.path ? [item.path.replaceAll("\\", "/")] : [])))
    const content: Record<Exclude<Category, "all">, Entry[]> = {
      actions: actions().filter(matches),
      chats,
      spaces: [...saved, ...resources.filter((item) => !paths.has(item.path!.replaceAll("\\", "/")))].filter(matches),
      files: found,
      text: lines,
    }
    const preview = state.category === "all" && !state.query
    return categories
      .filter((category): category is Exclude<Category, "all"> => category !== "all")
      .filter((category) => (state.category === "all" ? category !== "text" : category === state.category))
      .map((category) => ({
        category,
        entries: preview
          ? content[category].slice(0, category === "chats" ? 5 : 2)
          : category === "chats" || (category === "spaces" && !state.query)
            ? content[category]
            : content[category].slice(0, 40),
      }))
      .filter((group) => group.entries.length)
  })
  const entries = createMemo(() => (settled() ? groups().flatMap((group) => group.entries) : []))
  createEffect(() => {
    // A match may live beyond the first index page; don't report an empty result early.
    if (
      client &&
      props.current() &&
      searchingSpaces() &&
      settled() &&
      state.query &&
      library.hasNextPage &&
      !library.isFetching &&
      !library.isError &&
      entries().filter((entry) => entry.kind === "spaces").length < 40
    )
      void library.fetchNextPage()
  })
  const busy = () =>
    !settled() ||
    (searchingChats() && history.isFetching) ||
    (searchingSpaces() && (libraryRoot.isFetching || library.isFetching)) ||
    files.isFetching ||
    text.isFetching
  const error = () =>
    (searchingChats() && history.error) ||
    (searchingSpaces() && (libraryRoot.error || library.error)) ||
    ((state.category === "all" || state.category === "files") && files.error) ||
    (state.category === "text" && text.error)
  createEffect(() => {
    state.text
    state.category
    state.archived
    setState("active", "")
    if (results) results.scrollTop = 0
  })
  const select = (entry: Entry) => {
    if (!props.current() || !settled()) return
    modal.close()
    if (entry.workbenchItem) {
      setSearchParams({ activity: "library", workbenchItem: entry.workbenchItem, workbenchTable: undefined, workbenchDirectory: undefined, libraryLocal: undefined })
      return
    }
    if (entry.kind === "actions") {
      if (entry.command === "project.open") props.openDirectory()
      if (entry.command !== "project.open" && entry.command) command.trigger(entry.command, "palette")
      return
    }
    if (entry.kind === "chats" && entry.sessionID && entry.directory) {
      context.projects.open(entry.directory)
      context.projects.touch(entry.directory)
      tabs.addSessionTab({ server, sessionId: entry.sessionID })
      navigate(sessionHref(server, entry.sessionID))
      return
    }
    if (!props.directory || !entry.path || (!props.sessionID && !props.draftID)) return
    const key = SessionStateKey.from(
      context.sdk.scope,
      SessionRouteKey.fromRoute(base64Encode(props.directory), props.sessionID ?? props.draftID),
    )
    const tab = createPathHelpers(() => props.directory!).tab(entry.path)
    layout.tabs(key).open(tab)
    layout.view(key).reviewPanel.open()
    layout.tabs(key).setActive(tab)
  }
  const move = (event: KeyboardEvent) => {
    if (event.isComposing || !settled() || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return
    if (event.currentTarget === results && !(event.target instanceof HTMLElement && event.target.matches("[data-search-result]"))) return
    const rows = [...results.querySelectorAll<HTMLElement>("[data-search-result]")]
    if (!rows.length) return
    event.preventDefault()
    if (event.key === "Enter") {
      ;(rows.find((row) => row.dataset.searchResult === state.active) ?? rows[0]!).click()
      return
    }
    const index = rows.findIndex((row) => row === document.activeElement)
    const next =
      index < 0
        ? event.key === "ArrowDown"
          ? 0
          : rows.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
    rows[next]!.focus({ preventScroll: true })
    rows[next]!.scrollIntoView({ block: "nearest" })
  }
  const rowContent = (entry: Entry) => (
    <>
      <Show
        when={entry.path}
        fallback={
          <Icon
            name={
              entry.kind === "chats"
                ? "speech-bubble"
                : entry.workbenchItem
                  ? "open-file"
                  : entry.command === "project.open"
                    ? "folder"
                    : "edit"
            }
            size="small"
          />
        }
      >
        <FileIcon node={{ path: entry.path!, type: "file" }} />
      </Show>
      <span class="web-chat-search-title">{entry.title}</span>
      <Show when={entry.detail}>
        <span class="web-chat-search-meta" title={entry.detail}>
          {entry.detail}
        </span>
      </Show>
      <Show when={entry.shortcut}>
        <kbd>{entry.shortcut}</kbd>
      </Show>
    </>
  )
  return (
    <DialogV2 class="web-chat-search-dialog">
      <DialogHeader hideClose>
        <DialogTitle>{language.t("home.sessions.search.placeholder")}</DialogTitle>
      </DialogHeader>
      <DialogBody>
      <div class="web-chat-search" data-component="web-chat-search">
        <div class="web-chat-search-input">
          <input
            autofocus
            type="search"
            autocomplete="off"
            spellcheck={false}
            aria-label={language.t("home.sessions.search.placeholder")}
            placeholder={language.t("web.search.placeholder")}
            value={state.text}
            onInput={(event) => setState("text", event.currentTarget.value)}
            onKeyDown={move}
          />
          <span class="web-chat-search-loading" aria-hidden="true">
            <Show when={busy()}>
              <span class="web-running-ring" />
            </Show>
          </span>
        </div>
        <div ref={results} class="web-chat-search-results" aria-busy={busy()} onKeyDown={move}>
          <Show when={state.category === "chats"}>
            <label class="web-chat-search-archive">
              <input
                type="checkbox"
                checked={state.archived}
                onChange={(event) => setState("archived", event.currentTarget.checked)}
              />
              {language.t("web.header.archivedChats")}
            </label>
          </Show>
          <For each={settled() ? groups() : []}>
            {(group) => (
              <section aria-label={label(group.category)}>
                <h3>{group.category === "actions" ? language.t("web.search.quickActions") : label(group.category)}</h3>
                <For each={group.entries}>
                  {(entry) => (
                    <Show
                      when={entry.sessionID || entry.data}
                      fallback={
                        <button
                          type="button"
                          class="web-chat-search-row"
                          data-search-result={entry.id}
                          data-active={state.active === entry.id ? "" : undefined}
                          title={entry.path ?? entry.title}
                          onFocus={() => setState("active", entry.id)}
                          onPointerMove={(event) => {
                            if (event.movementX || event.movementY) setState("active", entry.id)
                          }}
                          onClick={() => select(entry)}
                        >
                          {rowContent(entry)}
                        </button>
                      }
                    >
                      <a
                        class="web-chat-search-row"
                        data-search-result={entry.id}
                        data-active={state.active === entry.id ? "" : undefined}
                        href={entry.data ?? sessionHref(server, entry.sessionID!)}
                        download={entry.data ? entry.title : undefined}
                        title={entry.title}
                        onFocus={() => setState("active", entry.id)}
                        onPointerMove={(event) => {
                          if (event.movementX || event.movementY) setState("active", entry.id)
                        }}
                        onClick={(event) => {
                          if (
                            entry.data ||
                            event.button !== 0 ||
                            event.ctrlKey ||
                            event.metaKey ||
                            event.shiftKey ||
                            event.altKey
                          )
                            return
                          event.preventDefault()
                          select(entry)
                        }}
                      >
                        {rowContent(entry)}
                      </a>
                    </Show>
                  )}
                </For>
              </section>
            )}
          </For>
          <Show when={settled() && !busy() && !error() && !entries().length}>
            <p class="web-chat-search-state" role="status">
              {(state.category === "files" || state.category === "text") && (!client || state.query.length < 2)
                ? language.t(client ? "web.search.typeToSearch" : "web.search.chooseProject")
                : searchingChats()
                  ? state.query
                    ? language.t("home.sessions.search.noResults", { query: state.query })
                    : language.t("home.sessions.empty")
                  : language.t("palette.empty")}
            </p>
          </Show>
          <Show when={error()}>
            {(failure) => (
              <div class="web-chat-search-state" role="alert">
                <p>{searchingSpaces() && failure() === libraryRoot.error ? language.t("web.search.libraryUnavailable") : formatServerError(failure(), language.t)}</p>
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => {
                    if (searchingChats()) void history.refetch()
                    if (searchingSpaces()) {
                      if (libraryRoot.isError) void libraryRoot.refetch()
                      else if (libraryRoot.data && library.isError) void library.refetch()
                    }
                    if (files.isError) void files.refetch()
                    if (text.isError) void text.refetch()
                  }}
                >
                  {language.t("web.settings.retry")}
                </button>
              </div>
            )}
          </Show>
          <Show when={settled() && state.category === "spaces" && library.hasNextPage && !state.query}>
            <button
              class="web-chat-search-more"
              type="button"
              disabled={library.isFetchingNextPage}
              onClick={() => void library.fetchNextPage()}
            >
              {language.t("common.loadMore")}
            </button>
          </Show>
          <Show
            when={settled() && searchingChats() && history.hasNextPage && (state.category === "chats" || state.query)}
          >
            <button
              class="web-chat-search-more"
              type="button"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {language.t("common.loadMore")}
            </button>
          </Show>
        </div>
        <div class="web-chat-search-filters" role="tablist" aria-label={language.t("web.search.categories")}>
          <For each={categories}>
            {(category) => (
              <button
                type="button"
                role="tab"
                aria-selected={state.category === category}
                tabIndex={state.category === category ? 0 : -1}
                onClick={() => setState("category", category)}
                onKeyDown={(event) => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
                  event.preventDefault()
                  const next =
                    event.key === "Home"
                      ? categories[0]
                      : event.key === "End"
                        ? categories.at(-1)!
                        : categories[
                            (categories.indexOf(category) + (event.key === "ArrowRight" ? 1 : -1) + categories.length) %
                              categories.length
                          ]!
                  setState("category", next)
                  event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus()
                }}
              >
                {label(category)}
              </button>
            )}
          </For>
        </div>
      </div>
      </DialogBody>
    </DialogV2>
  )
}
