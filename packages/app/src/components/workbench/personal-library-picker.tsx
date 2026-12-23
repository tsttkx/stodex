import { useInfiniteQuery, useQuery } from "@tanstack/solid-query"
import { For, Show, createEffect, createMemo, on, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { normalizeSearch } from "@stodex-ai/schema/library-search"
import { Icon } from "@stodex-ai/ui/icon"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { sessionTitle } from "@/utils/session-title"
import { WebLoading } from "../web-loading"
import { loadHistoryPage } from "../web-session-history"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import { libraryDuplicateLocations, personalLibraryQuery } from "./personal-library"
import { useWorkbenchText } from "./copy"
import { libraryInlineMenuStyle, type LibraryInlineMenuPosition } from "./library-inline-menu"
import "../prompt-input/mention-popover.css"
import "./personal-library-picker.css"

export type LibraryReference = { id: string; kind: "page" | "file" | "space" | "folder"; title: string; path?: string }
export type LibraryPageReference = LibraryReference | { id: string; kind: "chat"; title: string }
export type LibraryPickerKey = "ArrowUp" | "ArrowDown" | "Enter"

export function PersonalLibraryPicker(props: {
  server: ServerSDK
  title: string
  kind?: LibraryPageReference["kind"]
  kinds?: readonly LibraryReference["kind"][]
  embedded?: boolean
  includeChats?: boolean
  exclude?: string
  inline?: {
    query?: string
    position?: LibraryInlineMenuPosition
    bind: (navigate: ((key: LibraryPickerKey) => boolean) | undefined) => void
    close: () => void
  }
  onSelect: (item: LibraryPageReference) => void
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const tabs = [["all", "all"], ["files", "files"], ["chats", "libraryReferenceChats"]] as const
  type Tab = (typeof tabs)[number][0]
  const [state, set] = createStore({ query: "", tab: "all" as Tab, active: "" })
  const input = () => props.inline?.query ?? state.query
  const [search, setSearch] = createStore({ text: "" })
  createEffect(() => {
    const value = input().trim()
    const timer = setTimeout(() => setSearch("text", value), 130)
    onCleanup(() => clearTimeout(timer))
  })
  const showChats = () => props.kind === "chat" || (!!props.includeChats && !props.kind && state.tab !== "files")
  const showItems = () => props.kind !== "chat" && state.tab !== "chats"
  const root = useQuery(() => ({ ...personalLibraryQuery(props.server), enabled: showItems() }))
  // Query data suspends on a cold load. Keep the editor mounted and report loading inside the results.
  const directory = () => root.isSuccess ? root.data : undefined
  const listing = useInfiniteQuery(() => ({
    queryKey: [props.server.scope, directory(), "web-workbench"],
    enabled: !!directory() && showItems(),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => (await props.server.createClient({ directory: directory()! }).workbench.list(
      { cursor: pageParam }, { signal, throwOnError: true },
    )).data,
    getNextPageParam: (page) => page.cursor,
    staleTime: 30_000,
    retry: false,
  }))
  const term = () => input().trim().slice(0, 200)
  const settled = () => !!term() && term() === search.text.slice(0, 200)
  const matches = useInfiniteQuery(() => {
    const query = search.text.slice(0, 200)
    const kind = props.kind === "chat" ? undefined : props.kind
    return {
      queryKey: [props.server.scope, directory(), "web-workbench", "search", { query, kind }],
      enabled: showItems() && !!directory() && settled(),
      initialPageParam: undefined as string | undefined,
      queryFn: async ({ pageParam, signal }) => (await props.server.createClient({ directory: directory()! }).workbench.list(
        { cursor: pageParam, query, kind }, { signal, throwOnError: true },
      )).data,
      getNextPageParam: (page) => page.cursor,
      retry: false,
    }
  })
  const current = () => term() ? matches : listing
  const chats = useInfiniteQuery(() => ({
    queryKey: ["library-chat-picker", props.server.scope, search.text],
    enabled: showChats(),
    initialPageParam: undefined as { cursor: number; cursorID?: string } | undefined,
    queryFn: ({ pageParam, signal }) => loadHistoryPage(props.server.client, undefined, pageParam, signal, search.text),
    getNextPageParam: (page) => page.next,
    retry: false,
  }))
  const entries = createMemo(() => showItems() && listing.isSuccess ? listing.data.pages.flatMap((page) => page.items) : [])
  const hits = createMemo(() => showItems() && settled() && matches.isSuccess
    ? matches.data.pages.flatMap((page) => page.items) : undefined)
  const items = createMemo(() => {
    // Show already loaded titles during typing, then use the full scoped result,
    // including matches found in descriptions and document bodies.
    const query = normalizeSearch(term())
    return (hits() ?? entries()).flatMap((item): (LibraryReference & { updatedAt: number })[] => {
      if (item.kind === "workflow" || item.kind === "experience" || item.id === props.exclude || (props.kind && item.kind !== props.kind)) return []
      if (props.kinds && !props.kinds.includes(item.kind)) return []
      if (query && !item.searchMatch && !normalizeSearch(item.title).includes(query)) return []
      return [{ id: item.id, kind: item.kind, title: item.title, path: item.path, updatedAt: item.updatedAt }]
    })
  })
  const locations = createMemo(() => libraryDuplicateLocations([...entries(), ...(hits() ?? [])], items(), t("library")))
  const results = createMemo(() => {
    const matchingChats = showChats() && chats.isSuccess && search.text === input().trim()
      ? chats.data?.pages.flatMap((page) => page.sessions.map((chat) => ({
        id: chat.id, title: sessionTitle(chat.title) || language.t("command.session.new"), kind: "chat" as const, updatedAt: chat.time.updated,
      }))) ?? [] : []
    return [...new Map([...items(), ...matchingChats].map((item) => [item.id, item])).values()]
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
  })
  const error = () => (showItems() ? root.error ?? current().error : undefined) ?? (showChats() ? chats.error : undefined)
  const pending = () => (showItems() && (root.isPending || (!!term() && !settled()) || current().isPending || current().isFetchingNextPage)) ||
    (showChats() && (search.text !== input().trim() || chats.isPending || chats.isFetchingNextPage))
  const more = () => (showItems() && current().hasNextPage) || (showChats() && chats.hasNextPage)
  createEffect(() => {
    if (!showItems()) return
    if (locations().incomplete && listing.hasNextPage && !listing.isFetching && !listing.isFetchNextPageError)
      void listing.fetchNextPage()
    if (settled() && items().length < 40 && matches.hasNextPage && !matches.isFetching && !matches.isFetchNextPageError)
      void matches.fetchNextPage()
  })
  let rows: HTMLDivElement | undefined
  let field: HTMLInputElement | undefined
  let focusFrame = 0
  const active = createMemo(() => results().find((item) => item.id === state.active) ?? results()[0])
  const navigate = (key: LibraryPickerKey) => {
    const list = results()
    if (!list.length) return false
    const selected = active()
    if (key === "Enter") {
      if (selected) props.onSelect(selected)
      return !!selected
    }
    const index = list.findIndex((item) => item.id === selected?.id)
    const next = (index + (key === "ArrowUp" ? -1 : 1) + list.length) % list.length
    set("active", list[next].id)
    const row = rows?.querySelector('[data-active]')?.getBoundingClientRect()
    if (rows && row) {
      const boundary = rows.getBoundingClientRect()
      if (row.top < boundary.top) rows.scrollTop += row.top - boundary.top
      if (row.bottom > boundary.bottom) rows.scrollTop += row.bottom - boundary.bottom
    }
    return true
  }
  createEffect(on([input, () => state.tab], () => {
    set("active", "")
    if (rows) rows.scrollTop = 0
  }, { defer: true }))
  onMount(() => {
    props.inline?.bind(navigate)
    if (props.inline && props.inline.query === undefined) focusFrame = requestAnimationFrame(() => field?.focus({ preventScroll: true }))
  })
  onCleanup(() => {
    props.inline?.bind(undefined)
    cancelAnimationFrame(focusFrame)
  })
  const searchField = () => (
    <input ref={field} type="search" autofocus={!props.inline} aria-label={t("librarySearchItems")}
      placeholder={t("librarySearchItems")} value={state.query}
      onInput={(event) => set("query", event.currentTarget.value)} onKeyDown={(event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter")) return
        if (navigate(event.key)) event.preventDefault()
      }} />
  )
  const candidates = () => (
    <>
      <Show when={props.includeChats && !props.kind}>
        <div role="tablist" aria-label={t("libraryReference")} class="wb-picker-tabs">
          <For each={tabs}>{(tab) => (
            <button type="button" role="tab" aria-selected={state.tab === tab[0]} onClick={() => set("tab", tab[0])}>{t(tab[1])}</button>
          )}</For>
        </div>
      </Show>
      <div ref={rows} class="prompt-mention-results wb-picker-results" data-component="personal-library-picker">
        <For each={results()}>{(item) => (
          <button type="button" class="prompt-mention-option" data-active={active()?.id === item.id ? "" : undefined}
            title={locations().labels.has(item.id) ? item.title + " · " + locations().labels.get(item.id) : item.title}
            onPointerMove={() => set("active", item.id)} onClick={() => props.onSelect(item)}>
            <span class="prompt-mention-icon">
              <Show when={item.kind === "chat"} fallback={<WorkbenchIcon name={item.kind === "file" ? libraryFileIcon(item.path) :
                item.kind === "page" || item.kind === "chat" ? "file" : item.kind} size={15} />}>
                <Icon name="speech-bubble" size="small" />
              </Show>
            </span>
            <span class="flex min-w-0 flex-col">
              <span class="prompt-mention-name">{item.title}</span>
              <Show when={locations().labels.get(item.id)}>{(label) =>
                <span class="prompt-mention-parent">{label()}</span>
              }</Show>
            </span>
          </button>
        )}</For>
        <Show when={error()}>
          <p class="wb-picker-status" role="alert">{formatServerError(error(), language.t)}</p>
          <button type="button" class="prompt-mention-option" onClick={() => {
            if (showItems() && root.isError) void root.refetch()
            if (showItems() && current().isError) void current().refetch()
            if (showChats() && chats.isError) void chats.refetch()
          }}>{t("retry")}</button>
        </Show>
        <Show when={!error() && pending()}><div class="wb-picker-status"><WebLoading /></div></Show>
        <Show when={more() && !pending()}>
          <button type="button" class="prompt-mention-option" onClick={() => {
            if (showItems() && current().hasNextPage) void current().fetchNextPage()
            if (showChats() && chats.hasNextPage) void chats.fetchNextPage()
          }}>{t("more")}</button>
        </Show>
        <Show when={!error() && !pending() && !more() && !results().length}>
          <p class="wb-picker-status">{t("noMatch")}</p>
        </Show>
      </div>
    </>
  )
  if (props.embedded) return <div class="wb-picker-dialog wb-tab-picker">{searchField()}{candidates()}</div>
  if (props.inline) return (
    <div class="prompt-mention-popover wb-page-mention" role="group" aria-label={props.title}
      data-side={props.inline.position?.above ? "above" : "below"} style={libraryInlineMenuStyle(props.inline.position)}
      onPointerDown={(event) => { if (event.target instanceof Element && event.target.closest("button")) event.preventDefault() }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.key !== "Escape" || event.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation()
        props.inline?.close()
      }}>
      <Show when={props.inline.query === undefined}><div class="wb-picker-search">{searchField()}</div></Show>
      {candidates()}
    </div>
  )
  return (
    <Dialog title={props.title}>
      <div class="wb-picker-dialog">
        {searchField()}
        {candidates()}
      </div>
    </Dialog>
  )
}
