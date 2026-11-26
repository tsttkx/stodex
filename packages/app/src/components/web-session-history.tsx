import { WebLoading } from "@/components/web-loading"
import { useCommand } from "@/context/command"
import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/solid-query"
import { loadPathQuery } from "@/context/global-sync/bootstrap"
import type { GlobalSession, StodexClient } from "@stodex-ai/sdk/v2/client"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { useLocation, useNavigate } from "@solidjs/router"
import { useGlobal, type ServerCtx } from "@/context/global"
import { useNotification } from "@/context/notification"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { sessionHref } from "@/utils/session-route"
import { sessionTitle } from "@/utils/session-title"
import { isDefaultSessionTitle, taskTitle } from "@/utils/web-session-title"
import { formatServerError } from "@/utils/server-errors"
import { getRelativeTime } from "@/utils/time"
import { pathKey } from "@/utils/path-key"
import { Persist, persisted } from "@/utils/persist"
import { WebSessionActions } from "./web-session-actions"
import { Portal } from "solid-js/web"
import { useDirectoryPicker } from "./directory-picker"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { createMediaQuery } from "@solid-primitives/media"

type HistoryCursor = { cursor: number; cursorID?: string }
type HistoryPage = { sessions: GlobalSession[]; next: HistoryCursor | undefined }

export function WebSessionHistory(props: {
  connection: ServerConnection.Any | undefined
  currentSessionID?: string
  visible: boolean
  grouped?: boolean
  projectsHeader?: JSX.Element
  onNavigate: () => void
}) {
  return (
    <Show when={props.connection && ServerConnection.key(props.connection)} keyed>
      {(_key) => <SessionHistory {...props} connection={props.connection!} />}
    </Show>
  )
}

function SessionHistory(props: {
  connection: ServerConnection.Any
  currentSessionID?: string
  visible: boolean
  grouped?: boolean
  projectsHeader?: JSX.Element
  onNavigate: () => void
}) {
  const language = useLanguage()
  const global = useGlobal()
  const queries = useQueryClient()
  const connection = props.connection
  const key = ServerConnection.key(connection)
  const context = global.ensureServerCtx(connection)
  const related = createMemo(() =>
    global.webSessions
      .related(context.sdk)
      .filter((connection) => ServerConnection.key(connection) !== key)
      .map((connection) => global.ensureServerCtx(connection)),
  )
  const queryKey = ["web-session-history", key, context.sdk.scope, { hasConversation: true }] as const
  const [state, setState] = createStore({
    recentOpen: true,
    motion: false,
    deleted: {} as Record<string, boolean>,
    paths: {} as Record<string, string[] | undefined>,
  })
  const [preferences, setPreferences] = persisted(
    Persist.serverGlobal(context.sdk.scope, `web-history-directories:${key}`),
    createStore({
      // Older expanded values included automatic expansion of the current project.
      expandedByUser: {} as Record<string, boolean | undefined>,
      pinned: {} as Record<string, boolean | undefined>,
    }),
  )
  const command = useCommand()
  command.register("web-history-pin", () => [
    {
      id: "web.session.pin",
      title: language.t(
        props.currentSessionID && preferences.pinned[props.currentSessionID] ? "web.sidebar.unpin" : "web.sidebar.pin",
      ),
      keybind: "mod+alt+p",
      disabled: !props.currentSessionID,
      onSelect: () => {
        if (props.currentSessionID) setPreferences("pinned", props.currentSessionID, (value) => !value)
      },
    },
  ])
  const history = useInfiniteQuery(() => ({
    queryKey,
    enabled: props.visible,
    initialPageParam: undefined as HistoryCursor | undefined,
    queryFn: ({ pageParam, signal }: { pageParam: HistoryCursor | undefined; signal: AbortSignal }) =>
      loadHistoryPage(context.sdk.client, undefined, pageParam, signal),
    getNextPageParam: (page: { next: HistoryCursor | undefined }) => page.next,
    refetchOnMount: "always",
    retry: false,
  }))
  const sessions = createMemo(() =>
    mergeHistory(history.data?.pages.flatMap((page) => page.sessions) ?? [], context, state.deleted, related()).sort(
      (a, b) => Number(!!preferences.pinned[b.id]) - Number(!!preferences.pinned[a.id]),
    ),
  )
  const byID = createMemo(() => new Map(sessions().map((session) => [session.id, session])))
  const projectsOpened = createMemo<boolean>((opened) => opened || !!props.grouped, false)
  const currentDirectory = createMemo(() => {
    const id = props.currentSessionID
    if (!id) return
    return context.sync.session.data.info[id]?.directory ?? sessions().find((session) => session.id === id)?.directory
  })
  createEffect(() => {
    const current = currentDirectory()
    const paths = sessions().map((session) => session.directory)
    if (current) paths.push(current)
    paths.forEach((path) =>
      setState("paths", historyDirectoryKey(path), (known = []) => (known.includes(path) ? known : [...known, path])),
    )
  })
  const directories = createMemo(() => {
    const groups = new Map<string, { paths: string[]; sessions: GlobalSession[] }>()
    sessions().forEach((session) => {
      const key = historyDirectoryKey(session.directory)
      const group = groups.get(key)
      if (group) {
        group.sessions.push(session)
        if (!group.paths.includes(session.directory)) group.paths.push(session.directory)
      }
      if (!group) groups.set(key, { paths: [session.directory], sessions: [session] })
    })
    const current = currentDirectory()
    if (current) {
      const key = historyDirectoryKey(current)
      const group = groups.get(key)
      if (!group) groups.set(key, { paths: [current], sessions: [] })
      if (group && !group.paths.includes(current)) group.paths.push(current)
    }
    Object.entries(state.paths).forEach(([key, paths]) => {
      if (!paths) return
      const group = groups.get(key)
      if (!group) groups.set(key, { paths, sessions: [] })
      if (group) group.paths = [...new Set([...group.paths, ...paths])]
    })
    ;[context, ...related()]
      .flatMap((source) => source.projects.list())
      .forEach((project) => {
        const key = historyDirectoryKey(project.worktree)
        if (!groups.has(key)) groups.set(key, { paths: [project.worktree], sessions: [] })
      })
    return groups
  })
  createEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (!alive || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void queries.invalidateQueries({ queryKey, refetchType: "active" })
      }, 150)
    }
    const stops = [context, ...related()].map((source) =>
      source.sdk.event.listen(({ name, details: event }) => {
        if (event.type === "session.deleted") {
          const id = event.properties.info.id
          setState("deleted", id, true)
          // An in-flight metadata snapshot captured before deletion must not
          // restore the row, including when this server is selected again.
          void queries.cancelQueries({ queryKey }, { revert: false }).then(() => {
            queries.setQueriesData<InfiniteData<HistoryPage>>({ queryKey }, (data) =>
              data
                ? {
                    ...data,
                    pages: data.pages.map((page) => ({
                      ...page,
                      sessions: page.sessions.filter((session) => session.id !== id),
                    })),
                  }
                : data,
            )
            refresh()
          })
          return
        }
        if (event.type === "session.created" || event.type === "session.updated") {
          if (event.type === "session.created") setState("deleted", event.properties.info.id, false)
          if (!event.properties.info.parentID) refresh()
          return
        }
        if (
          event.type === "session.next.prompt.admitted" ||
          event.type === "session.next.prompt.decided" ||
          event.type === "session.next.prompted" ||
          event.type === "session.next.step.ended" ||
          (name === "global" && (event.type === "server.connected" || event.type === "global.disposed"))
        )
          refresh()
      }),
    )
    onCleanup(() => {
      alive = false
      stops.forEach((stop) => stop())
      if (timer !== undefined) clearTimeout(timer)
    })
  })

  return (
    <nav
      class="web-session-list"
      data-component="web-session-history"
      data-motion={state.motion}
      aria-label={language.t("sidebar.project.recentSessions")}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-action="history-projects"], [data-action="history-recent"]')
        )
          setState("motion", true)
      }}
    >
      <Show when={history.isLoading}>
        <p class="web-history-message">
          <WebLoading fill />
        </p>
      </Show>
      {props.projectsHeader}
      <Show when={projectsOpened()}>
        <div class="web-history-projects" hidden={!props.grouped} inert={!props.grouped} aria-hidden={!props.grouped}>
          <For each={[...directories().keys()]}>
            {(directory) => (
              <DirectoryHistory
                directory={directory}
                project={[context, ...related()]
                  .flatMap((source) => source.projects.list())
                  .find((project) => historyDirectoryKey(project.worktree) === directory)}
                paths={directories().get(directory)?.paths ?? []}
                context={context}
                server={key}
                queryKey={queryKey}
                seed={directories().get(directory)?.sessions ?? []}
                deleted={state.deleted}
                pinned={preferences.pinned}
                onPin={(id) => setPreferences("pinned", id, (value) => !value)}
                expanded={preferences.expandedByUser[directory] ?? false}
                visible={props.visible && !!props.grouped}
                currentSessionID={props.currentSessionID}
                current={historyDirectoryKey(currentDirectory() ?? "") === directory}
                onToggle={() => setPreferences("expandedByUser", directory, (value) => !value)}
                onNavigate={props.onNavigate}
                onArchive={(id) => setState("deleted", id, true)}
              />
            )}
          </For>
        </div>
      </Show>
      <button
        class="web-history-heading"
        type="button"
        data-action="history-recent"
      onScroll={(event) => {
        if (!props.visible || !state.recentOpen || !history.hasNextPage || history.isFetching || history.isError) return
        const list = event.currentTarget
        if (list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop < 120)
          void history.fetchNextPage({ cancelRefetch: false })
      }}
        aria-expanded={state.recentOpen}
        onClick={() => setState("recentOpen", !state.recentOpen)}
      >
        {language.t("web.sidebar.recent")}
        <span style={{ transform: state.recentOpen ? undefined : "rotate(-90deg)" }}>
          <Icon name="chevron-down" />
        </span>
      </button>
      <div class="web-history-recent" hidden={!state.recentOpen} inert={!state.recentOpen} aria-hidden={!state.recentOpen}>
        <For each={sessions().map((session) => session.id)}>
          {(sessionID) => (
            <Show when={byID().get(sessionID)}>
              {(session) => (
                <HistoryRow
                  session={session()}
                  pinned={!!preferences.pinned[sessionID]}
                  onPin={() => setPreferences("pinned", sessionID, (value) => !value)}
                  context={context}
                  server={key}
                  currentSessionID={props.currentSessionID}
                  onNavigate={props.onNavigate}
                  onArchive={(id) => setState("deleted", id, true)}
                />
              )}
            </Show>
          )}
        </For>
        <Show when={history.isError}>
          <div class="web-history-message" role="alert">
            <p>{formatServerError(history.error, language.t)}</p>
            <button
              type="button"
              data-action="history-session-retry"
              onClick={() => void (history.isFetchNextPageError ? history.fetchNextPage() : history.refetch())}
            >
              {language.t("web.settings.retry")}
            </button>
          </div>
        </Show>
        <Show when={!history.isLoading && !history.isError && !sessions().length}>
          <p class="web-history-message">{language.t("home.sessions.empty")}</p>
        </Show>
        <Show when={history.hasNextPage}>
          <button
            class="web-history-more"
            type="button"
            data-action="history-session-more"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? <WebLoading /> : language.t("common.loadMore")}
          </button>
        </Show>
      </div>
    </nav>
  )
}

function HistoryRow(props: {
  pinned: boolean
  onPin: () => void
  session: GlobalSession
  context: ServerCtx
  server: ServerConnection.Key
  currentSessionID?: string
  onNavigate: () => void
  onArchive: (id: string) => void
}) {
  const language = useLanguage()
  const notification = useNotification()
  const tabs = useTabs()
  const navigate = useNavigate()
  const global = useGlobal()
  const [state, setState] = createStore({
    menu: false,
    hover: false,
    pointer: false,
    hoverTime: Date.now(),
    left: 0,
    top: 0,
  })
  const previewID = createUniqueId()
  let hoverTimer: ReturnType<typeof setTimeout> | undefined
  const hidePreview = () => {
    clearTimeout(hoverTimer)
    setState({ hover: false, pointer: false })
  }
  const showPreview = (element: HTMLElement) => {
    clearTimeout(hoverTimer)
    const rect = element.getBoundingClientRect()
    setState({
      pointer: true,
      hoverTime: Date.now(),
      left: Math.max(12, Math.min(rect.right + 8, innerWidth - Math.min(320, innerWidth - 24) - 12)),
      top: Math.max(12, Math.min(rect.top, innerHeight - 96)),
    })
    hoverTimer = setTimeout(() => setState("hover", !state.menu), 400)
  }
  createEffect(() => {
    if (!state.pointer) return
    window.addEventListener("scroll", hidePreview, true)
    window.addEventListener("resize", hidePreview)
    onCleanup(() => {
      clearTimeout(hoverTimer)
      window.removeEventListener("scroll", hidePreview, true)
      window.removeEventListener("resize", hidePreview)
    })
  })
  onCleanup(() => clearTimeout(hoverTimer))
  const displayTitle = () =>
    isDefaultSessionTitle(props.session.title, props.session.metadata?.manualTitle)
      ? language.t("command.session.new")
      : sessionTitle(props.session.title)
  const unread = () => {
    if (props.currentSessionID === props.session.id) return false
    const owner = global.webSessions.owner(props.context.sdk, props.session.id)
    return (
      notification.ensureServerState(props.server).session.unseenCount(props.session.id) > 0 ||
      (!!owner && notification.ensureServerState(ServerConnection.key(owner)).session.unseenCount(props.session.id) > 0)
    )
  }
  const busy = () => {
    const owner = global.webSessions.owner(props.context.sdk, props.session.id)
    const context = owner ? global.ensureServerCtx(owner) : props.context
    const status = context.sync.session.data.session_status[props.session.id]?.type
    return status === "busy" || status === "retry"
  }
  return (
    <div
      class="web-history-row"
      data-active={props.currentSessionID === props.session.id}
      data-busy={busy()}
      data-unread={unread()}
      data-menu-open={state.menu || undefined}
      data-hovered={state.pointer || undefined}
      onPointerMove={(event) => {
        if (state.pointer) return
        const link = event.currentTarget.querySelector<HTMLElement>(".web-history-session")
        if (link) showPreview(link)
      }}
      onPointerLeave={hidePreview}
      onContextMenu={(event) => {
        event.preventDefault()
        setState("menu", true)
      }}
      onKeyDown={(event) => {
        if (event.key === "F10" && event.shiftKey) {
          event.preventDefault()
          setState("menu", true)
        }
      }}
    >
      <a
        aria-describedby={state.hover ? previewID : undefined}
        onFocus={(event) => showPreview(event.currentTarget)}
        onBlur={hidePreview}
        class="web-history-session"
        data-action="history-session-select"
        data-session-id={props.session.id}
        href={sessionHref(props.server, props.session.id)}
        aria-current={props.currentSessionID === props.session.id ? "page" : undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          const selected = props.context.sync.session
          if (!selected.peek(props.session.id)) selected.remember(props.session)
          // Start the visible turn before opening the workspace fans out into directory queries.
          void selected.sync(props.session.id).catch(() => {})
          props.context.projects.open(props.session.directory)
          props.context.projects.touch(props.session.directory)
          const destination = global.webSessions.destination(props.context.sdk, props.session.id)
          const server = destination ? ServerConnection.key(destination) : props.server
          const target = destination ? global.ensureServerCtx(destination) : props.context
          // The selected list row already has the title and directory. Seed
          // only a missing entry; never replace newer live session metadata.
          if (!target.sync.session.peek(props.session.id)) target.sync.session.remember(props.session)
          notification.ensureServerState(props.server).session.markViewed(props.session.id)
          notification.ensureServerState(server).session.markViewed(props.session.id)
          tabs.addSessionTab({ server: props.server, sessionId: props.session.id })
          navigate(sessionHref(props.server, props.session.id))
          props.onNavigate()
        }}
      >
        <span>{displayTitle()}</span>
        <Show when={unread()}>
          <span class="web-unread-dot" role="status" aria-label={language.t("web.session.unread")} />
        </Show>
        <Show when={busy()}>
          <span class="web-running-ring" role="status" aria-label={language.t("ui.sessionTurn.status.thinking")} />
        </Show>
      </a>
      <Show when={state.hover && !state.menu}>
        <Portal>
          <div
            id={previewID}
            role="tooltip"
            class="web-history-preview"
            data-component="web-history-preview"
            style={{ position: "fixed", left: `${state.left}px`, top: `${state.top}px` }}
          >
            <header>
              <strong>{displayTitle()}</strong>
              <time
                datetime={new Date(props.session.time.updated).toISOString()}
                title={new Date(props.session.time.updated).toLocaleString(language.intl())}
              >
                {getRelativeTime(new Date(props.session.time.updated).toISOString(), language.t, state.hoverTime)}
              </time>
            </header>
            <div>
              <Icon name="folder" />
              <span title={props.session.directory}>
                {props.session.directory.split(/[\\/]/).filter(Boolean).at(-1) || props.session.directory}
              </span>
            </div>
          </div>
        </Portal>
      </Show>
      <WebSessionActions
        session={props.session}
        pinned={props.pinned}
        onPin={props.onPin}
        open={state.menu}
        onOpenChange={(open) => setState({ menu: open, hover: false })}
        context={props.context}
        server={props.server}
        onArchive={() => props.onArchive(props.session.id)}
      />
    </div>
  )
}

function DirectoryHistory(props: {
  directory: string
  project?: { name?: string; worktree: string }
  paths: string[]
  context: ServerCtx
  server: ServerConnection.Key
  queryKey: readonly unknown[]
  seed: GlobalSession[]
  deleted: Record<string, boolean>
  pinned: Record<string, boolean | undefined>
  onPin: (id: string) => void
  expanded: boolean
  current: boolean
  visible: boolean
  currentSessionID?: string
  onToggle: () => void
  onNavigate: () => void
  onArchive: (id: string) => void
}) {
  const language = useLanguage()
  const tabs = useTabs()
  const notification = useNotification()
  const id = createUniqueId()
  const location = useLocation()
  const picker = useDirectoryPicker()
  const ownership = createSessionOwnership(() => `${props.server}:${location.pathname}${location.search}`)
  const openDraft = (directory: string) => {
    props.context.projects.open(directory)
    props.context.projects.touch(directory)
    tabs.newDraft({ server: props.server, directory }, undefined, { fresh: true })
    props.onNavigate()
  }
  const availability = useQuery(() => ({
    ...loadPathQuery(props.context.sdk.scope, props.paths[0] ?? null, props.context.sdk.client),
    enabled: props.visible && !!props.paths[0],
    staleTime: 15_000,
  }))
  const [sources, setSources] = createStore<Record<string, DirectoryHistoryPage | undefined>>({})
  const [state, setState] = createStore({ count: 5, present: props.expanded })
  const historyOpened = createMemo<boolean>((opened) => opened || props.expanded, false)
  const reducedMotion = createMediaQuery("(prefers-reduced-motion: reduce)")
  let content: HTMLDivElement | undefined
  createEffect(
    on(
      () => [props.expanded, reducedMotion()] as const,
      ([expanded, reduced]) => {
        if (expanded) setState("present", true)
        const node = content
        if (reduced || !node) {
          setState("present", expanded)
          return
        }
        const animation = node.animate(
          [{ transform: "translateY(-4px)", opacity: 0 }, { transform: "translateY(0)", opacity: 1 }],
          { duration: expanded ? 150 : 110, direction: expanded ? "normal" : "reverse", easing: "ease-out" },
        )
        animation.onfinish = () => { if (!expanded) setState("present", false) }
        onCleanup(() => animation.cancel())
      },
      { defer: true },
    ),
  )
  const histories = createMemo(() => props.paths.flatMap((path) => sources[path] ?? []))
  const loading = () => histories().some((source) => source.loading)
  const failed = () => histories().find((source) => source.failed)
  const next = () => histories().find((source) => source.hasNext)
  const fetching = () => histories().some((source) => source.fetching)
  const sessions = createMemo(() =>
    !historyOpened() ? props.seed : mergeHistory([...props.seed, ...histories().flatMap((source) => source.sessions)], props.context, props.deleted)
      .filter((session) => historyDirectoryKey(session.directory) === props.directory)
      .sort((a, b) => Number(!!props.pinned[b.id]) - Number(!!props.pinned[a.id])),
  )
  const byID = createMemo(() => new Map(sessions().map((session) => [session.id, session])))

  return (
    <>
      <For each={historyOpened() ? props.paths : []}>
        {(directory) => (
          <DirectoryHistorySource
            directory={directory}
            client={props.context.sdk.client}
            queryKey={props.queryKey}
            enabled={props.visible && props.expanded}
            onChange={(source) => setSources(directory, source)}
          />
        )}
      </For>
      <Show when={sessions().length || loading() || failed() || props.current || props.project}>
        <section
          class="web-history-directory"
          data-component="web-history-directory"
          data-directory={props.directory}
          data-directory-missing={availability.data?.directoryStatus === "missing"}
        >
          <div class="web-history-directory-heading">
            <button
              class="web-history-directory-toggle"
              type="button"
              data-action="history-directory-toggle"
              data-active={props.current}
              title={props.paths[0]}
              aria-expanded={props.expanded}
              aria-controls={id}
              onClick={props.onToggle}
            >
              <svg
                class="web-project-folder"
                data-open={props.expanded}
                width="16"
                height="16"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                stroke-width="1.2"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path class="web-project-folder-back" d="M3 16V4h5l2 2h7v10H3Z" />
                <path class="web-project-folder-front" d="M3 16 5.5 8h13L16 16H3Z" />
              </svg>
              <span>
                {props.project?.name || props.paths[0]?.split(/[\\/]/).filter(Boolean).at(-1) || props.paths[0]}
              </span>
              <Show
                when={props.paths.some(
                  (path) => notification.ensureServerState(props.server).project.unseenCount(path) > 0,
                )}
              >
                <span class="web-unread-dot" role="status" aria-label={language.t("web.session.unread")} />
              </Show>
            </button>
            <button
              type="button"
              class="web-project-new-session"
              data-action="history-directory-new"
              aria-label={language.t("web.project.newSession")}
              title={language.t("web.project.newSession")}
              onClick={() => {
                const directory = props.paths[0]
                if (!directory) return
                if (availability.data?.directoryStatus && availability.data.directoryStatus !== "available") {
                  const owner = ownership.capture()
                  void picker({
                    server: props.context.sdk.server,
                    title: language.t("command.project.open"),
                    onSelect: (result) => {
                      const selected = Array.isArray(result) ? result[0] : result
                      if (selected && owner.current()) openDraft(selected)
                    },
                  })
                  return
                }
                openDraft(directory)
              }}
            >
              <Icon name="edit" />
            </button>
          </div>
          <div
            ref={content}
            id={id}
            class="web-history-directory-sessions"
            hidden={!state.present}
            inert={!props.expanded}
            aria-hidden={!props.expanded}
          >
            <Show when={state.present}>
              <For
                each={sessions()
                  .slice(0, state.count)
                  .map((session) => session.id)}
              >
                {(sessionID) => (
                  <Show when={byID().get(sessionID)}>
                    {(session) => (
                      <HistoryRow
                        session={session()}
                        pinned={!!props.pinned[sessionID]}
                        onPin={() => props.onPin(sessionID)}
                        context={props.context}
                        server={props.server}
                        currentSessionID={props.currentSessionID}
                        onNavigate={props.onNavigate}
                        onArchive={props.onArchive}
                      />
                    )}
                  </Show>
                )}
              </For>
              <Show when={loading() && !sessions().length}>
                <p class="web-history-message">
                  <WebLoading />
                </p>
              </Show>
              <Show when={failed()}>
                <div class="web-history-message" role="alert">
                  <p>{formatServerError(failed()?.error, language.t)}</p>
                  <button
                    type="button"
                    data-action="history-directory-retry"
                    onClick={() => {
                      histories()
                        .filter((source) => source.failed)
                        .forEach((source) => source.retry())
                    }}
                  >
                    {language.t("web.settings.retry")}
                  </button>
                </div>
              </Show>
              <Show when={state.count < sessions().length || next()}>
                <button
                  class="web-history-more"
                  type="button"
                  data-action="history-directory-more"
                  disabled={loading() || !!failed() || fetching()}
                  onClick={() => {
                    if (state.count < sessions().length) {
                      setState("count", state.count + 5)
                      return
                    }
                    setState("count", state.count + 5)
                    const source = next()
                    if (source) {
                      source.fetchNext()
                      return
                    }
                  }}
                >
                  {loading() || fetching() ? <WebLoading /> : language.t("web.sidebar.showMore")}
                </button>
              </Show>
            </Show>
          </div>
        </section>
      </Show>
    </>
  )
}

type DirectoryHistoryPage = {
  sessions: GlobalSession[]
  loading: boolean
  fetching: boolean
  failed: boolean
  error: unknown
  hasNext: boolean
  retry: () => void
  fetchNext: () => void
}

// The API filters exact stored paths. Windows aliases share a visual group,
// while each original spelling retains its own cursor and cache.
function DirectoryHistorySource(props: {
  directory: string
  client: StodexClient
  queryKey: readonly unknown[]
  enabled: boolean
  onChange: (page: DirectoryHistoryPage | undefined) => void
}) {
  const history = useInfiniteQuery(() => ({
    queryKey: [...props.queryKey, props.directory],
    enabled: props.enabled,
    initialPageParam: undefined as HistoryCursor | undefined,
    queryFn: ({ pageParam, signal }: { pageParam: HistoryCursor | undefined; signal: AbortSignal }) =>
      loadHistoryPage(props.client, props.directory, pageParam, signal),
    getNextPageParam: (page: HistoryPage) => page.next,
    refetchOnMount: "always",
    retry: false,
  }))
  createEffect(() =>
    props.onChange({
      sessions: history.data?.pages.flatMap((page) => page.sessions) ?? [],
      loading: history.isLoading,
      fetching: history.isFetchingNextPage,
      failed: history.isError,
      error: history.error,
      hasNext: history.hasNextPage,
      retry: () => void history.refetch(),
      fetchNext: () => void history.fetchNextPage(),
    }),
  )
  onCleanup(() => props.onChange(undefined))
  return null
}

export function historyDirectoryKey(directory: string) {
  const key = pathKey(directory)
  return /^[a-z]:/i.test(key) || key.startsWith("//") ? key.toLowerCase() : key
}

export async function loadHistoryPage(
  client: StodexClient,
  directory: string | undefined,
  pageParam: HistoryCursor | undefined,
  signal: AbortSignal,
  search?: string,
  archived?: boolean,
): Promise<HistoryPage> {
  const response = await client.experimental.session.list(
    { roots: true, hasConversation: "true", directory, search: search || undefined, archived, limit: 64, ...pageParam },
    { signal, throwOnError: true },
  )
  const raw = response.response.headers.get("x-next-cursor")
  const cursor = raw === null ? undefined : Number(raw)
  const cursorID = response.response.headers.get("x-next-cursor-id") || undefined
  return {
    sessions: response.data ?? [],
    next:
      cursor !== undefined &&
      Number.isFinite(cursor) &&
      (!pageParam ||
        cursor < pageParam.cursor ||
        (cursor === pageParam.cursor && !!cursorID && !!pageParam.cursorID && cursorID < pageParam.cursorID))
        ? { cursor, cursorID }
        : undefined,
  }
}

function mergeHistory(
  sessions: GlobalSession[],
  context: ServerCtx,
  deleted: Record<string, boolean>,
  related: ServerCtx[] = [],
) {
  const byID = new Map<string, GlobalSession>()
  sessions.forEach((session) => {
    const previous = byID.get(session.id)
    if (!previous || session.time.updated >= previous.time.updated) byID.set(session.id, session)
  })
  // First-send messages are visible before their owner finishes starting.
  // Keep these rows without exposing empty drafts or model-switch-only sessions.
  const contexts = [context, ...related]
  contexts.forEach((context) =>
    Object.entries(context.sync.session.data.message).forEach(([id, messages]) => {
      const listed = byID.get(id)
      if (
        (listed && !isDefaultSessionTitle(listed.title, listed.metadata?.manualTitle)) ||
        !messages.some((message) => message.role === "user" && context.sync.session.optimistic.has(id, message.id))
      )
        return
      const info = context.sync.session.data.info[id]
      if (!info) return
      const first = messages.find((message) => message.role === "user")
      const text = first && context.sync.session.parts(first.id).find((part) => part.type === "text" && !part.synthetic)
      byID.set(id, {
        ...info,
        project: null,
        title:
          isDefaultSessionTitle(info.title, info.metadata?.manualTitle) && text?.type === "text" && text.text.trim()
            ? taskTitle(text.text) || info.title
            : info.title,
      })
    }),
  )
  return [...byID.values()]
    .map((session) => {
      const live = contexts
        .map((context) => context.sync.session.data.info[session.id])
        .filter((info) => !!info)
        .sort((a, b) => b.time.updated - a.time.updated)[0]
      return live && live.time.updated >= session.time.updated
        ? {
            ...session,
            ...live,
            title: isDefaultSessionTitle(live.title, live.metadata?.manualTitle) ? session.title : live.title,
          }
        : session
    })
    .filter((session) => !session.parentID && !session.time.archived && !deleted[session.id])
    .sort((a, b) => b.time.updated - a.time.updated || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
}
