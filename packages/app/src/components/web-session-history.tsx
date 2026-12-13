import { WebLoading } from "@/components/web-loading"
import { useCommand } from "@/context/command"
import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useInfiniteQuery, useQueries, useQuery, useQueryClient, type InfiniteData } from "@tanstack/solid-query"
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
import { isTransientError } from "@stodex-ai/core/util/retry"
import { getRelativeTime } from "@/utils/time"
import { historyDirectoryKey } from "@/utils/path-key"
export { historyDirectoryKey } from "@/utils/path-key"
import { Persist, persisted } from "@/utils/persist"
import { WebSessionActions } from "./web-session-actions"
import { Portal } from "solid-js/web"
import { useDirectoryPicker } from "./directory-picker"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { archiveHomeSession } from "@/pages/home-session-archive"
import { WebProjectActions } from "./web-project-actions"
import type { LocalProject } from "@/context/layout"

type HistoryCursor = { cursor: number; cursorID?: string }
type HistoryPage = { sessions: GlobalSession[]; next: HistoryCursor | undefined }
const historyPreviewRequests = new WeakMap<ServerCtx, Promise<void>>()

export function WebSessionHistory(props: {
  connection: ServerConnection.Any | undefined
  currentSessionID?: string
  directory?: string | null
  visible: boolean
  grouped?: boolean
  projectsHeader?: (hasUnread: () => boolean) => JSX.Element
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
  directory?: string | null
  visible: boolean
  grouped?: boolean
  projectsHeader?: (hasUnread: () => boolean) => JSX.Element
  onNavigate: () => void
}) {
  const language = useLanguage()
  const global = useGlobal()
  const queries = useQueryClient()
  const connection = props.connection
  const key = ServerConnection.key(connection)
  const context = global.ensureServerCtx(connection)
  const navigate = useNavigate()
  const location = useLocation()
  const tabs = useTabs()
  const notification = useNotification()
  const navigation = createSessionOwnership(() => `${location.pathname}${location.search}:${props.visible}`)
  const related = createMemo(() =>
    global.webSessions
      .related(context.sdk)
      .filter((connection) => ServerConnection.key(connection) !== key)
      .map((connection) => global.ensureServerCtx(connection)),
  )
  const queryKey = ["web-session-history", key, context.sdk.scope, { hasConversation: true }] as const
  const notices = createMemo(() => [...new Set([context, ...related()].map(source =>
    notification.ensureServerState(ServerConnection.key(source.sdk.server)),
  ))])
  const projectQueryKey = ["web-history-projects", key, context.sdk.scope] as const
  const unreadQueryKey = ["web-history-unread", key, context.sdk.scope] as const
  const [state, setState] = createStore({
    recentOpen: true,
    pendingSession: undefined as string | undefined,
    motion: false,
    deleted: {} as Record<string, boolean>,
    paths: {} as Record<string, string[] | undefined>,
  })
  let selection = 0
  createEffect(on(navigation.key, () => setState("pendingSession", undefined), { defer: true }))
  const selectSession = async (session: GlobalSession) => {
    const request = ++selection
    const owner = navigation.capture()
    const visible = context.sync.session
    const destination = global.webSessions.destination(context.sdk, session.id)
    const target = destination ? global.ensureServerCtx(destination).sync.session : visible
    if (!visible.peek(session.id)) visible.remember(session)
    if (!target.peek(session.id)) target.remember(session)
    // Keep the current transcript and its controls together while reading the new
    // one. A slower read from an earlier click must never take over the route.
    setState("pendingSession", session.id)
    if (target !== visible) void target.sync(session.id, { preferCache: true }).catch(() => {})
    const reads = [visible.sync(session.id, { preferCache: true })]
    if (!visible.lineage.peek(session.id)) reads.push(visible.lineage.resolve(session.id).then(() => {}))
    await Promise.allSettled(reads)
    if (request !== selection || !owner.current()) return
    setState("pendingSession", undefined)
    if (!context.projects.list().some(project => historyDirectoryKey(project.worktree) === historyDirectoryKey(session.directory)))
      context.projects.open(session.directory)
    context.projects.touch(session.directory)
    notification.ensureServerState(key).session.markViewed(session.id)
    if (destination) notification.ensureServerState(ServerConnection.key(destination)).session.markViewed(session.id)
    tabs.addSessionTab({ server: key, sessionId: session.id })
    navigate(sessionHref(key, session.id))
    props.onNavigate()
  }
  const [preferences, setPreferences] = persisted(
    Persist.serverGlobal(context.sdk.scope, `web-history-directories:${key}`),
    createStore({
      // Older expanded values included automatic expansion of the current project.
      expandedByUser: {} as Record<string, boolean | undefined>,
      pinned: {} as Record<string, boolean | undefined>,
      pinnedProjects: {} as Record<string, boolean | undefined>,
      projectSections: {} as Record<string, string | undefined>,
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
    queryKey: [...queryKey, "recent"],
    enabled: props.visible,
    initialPageParam: undefined as HistoryCursor | undefined,
    queryFn: ({ pageParam, signal }: { pageParam: HistoryCursor | undefined; signal: AbortSignal }) =>
      loadHistoryPage(context.sdk.client, undefined, pageParam, signal),
    getNextPageParam: (page: { next: HistoryCursor | undefined }) => page.next,
    refetchOnMount: "always",
    retry: false,
  }))
  const sessions = createMemo(() => {
    return mergeHistory(history.data?.pages.flatMap((page) => page.sessions) ?? [], context, state.deleted, related())
      .sort((a, b) => Number(!!preferences.pinned[b.id]) - Number(!!preferences.pinned[a.id]))
  })
  const byID = createMemo(() => new Map(sessions().map((session) => [session.id, session])))
  const projects = createMemo(() => {
    const result = new Map<string, LocalProject>()
    for (const source of [context, ...related()]) {
      for (const project of source.projects.list()) {
        const directory = historyDirectoryKey(project.worktree)
        if (!result.has(directory)) result.set(directory, project)
      }
    }
    return result
  })
  const projectsOpened = createMemo<boolean>((opened) => opened || !!props.grouped, false)
  const currentDirectory = createMemo(() => {
    if (props.directory !== undefined) return props.directory ?? undefined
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
    projects().forEach((project, key) => {
      const group = groups.get(key)
      if (!group) groups.set(key, { paths: [project.worktree], sessions: [] })
      if (group && !group.paths.includes(project.worktree)) group.paths.push(project.worktree)
    })
    ;[context, ...related()].forEach((source) =>
      Object.values(source.sync.session.data.info).forEach((session) => {
        if (!session?.directory || session.parentID) return
        const key = historyDirectoryKey(session.directory)
        if (!groups.has(key)) groups.set(key, { paths: [session.directory], sessions: [] })
      }),
    )
    return groups
  })
  // The recent list is paginated. Check unrepresented registered directories
  // using metadata only; absence from its first page does not mean empty.
  const projectChecks = useQueries(() => ({
    queries: history.hasNextPage ? [...directories()].filter(([, group]) => !group.sessions.length).map(([directory, group]) => ({
      queryKey: [...projectQueryKey, directory],
      enabled: props.visible,
      staleTime: 15_000,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = await context.sdk.client.experimental.session.list(
          { roots: true, hasConversation: "true", directory: group.paths[0], limit: 1 },
          { signal, throwOnError: true },
        )
        return result.data
      },
    })) : [],
  }))
  const projectSessions = createMemo(() => mergeHistory(
    [...sessions(), ...projectChecks.flatMap(check => check.data ?? [])], context, state.deleted, related(),
  ))
  const populated = createMemo(() => Map.groupBy(projectSessions(), session => historyDirectoryKey(session.directory)))
  const unreadCandidates = createMemo(() => [...new Map([...directories().keys()].flatMap(directory =>
    notices().flatMap(source => source.project.unseen(directory)).flatMap(notice =>
      notice.session && notice.session !== "global" && notice.session !== props.currentSessionID && !state.deleted[notice.session]
        ? [[notice.session, { sessionID: notice.session, directory: notice.directory! }] as const] : [],
    ),
  )).values()])
  const unreadChecks = useQueries(() => ({
    queries: history.hasNextPage ? unreadCandidates().filter(item => !byID().has(item.sessionID)).map(item => ({
      queryKey: [...unreadQueryKey, item.sessionID],
      enabled: props.visible,
      staleTime: 15_000,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = await context.sdk.client.session.get(item, { signal, throwOnError: true })
        return result.data
      },
    })) : [],
  }))
  const unreadProjects = createMemo(() => {
    const existing = new Map(mergeHistory(
      [...sessions(), ...unreadChecks.flatMap(check => check.data ? [{ ...check.data, project: null }] : [])],
      context, state.deleted, related(),
    ).map(session => [session.id, session]))
    return new Set(unreadCandidates().flatMap(item => {
      const session = existing.get(item.sessionID)
      return session ? [historyDirectoryKey(session.directory)] : []
    }))
  })
  const projectUnread = (directory: string) => unreadProjects().has(directory)
  const directoryOrder = createMemo(() => {
    const available = [...new Set([...projects().keys(), ...directories().keys()])].filter(
      (key) => populated().has(key) && ![context, ...related()].some((source) => source.projects.isClosed(key)),
    )
    const pinFirst = (keys: string[]) => keys.toSorted(
      (a, b) => Number(!!preferences.pinnedProjects[b]) - Number(!!preferences.pinnedProjects[a]),
    )
    const sections = Map.groupBy(available, (key) => preferences.projectSections[key] ?? "")
    return [
      ...pinFirst(sections.get("") ?? []),
      ...[...sections].flatMap(([section, keys]) => section ? pinFirst(keys) : []),
    ]
  })
  const sectionNames = createMemo(() =>
    [...new Set(Object.values(preferences.projectSections).filter((name): name is string => !!name))],
  )
  const closeProject = (key: string, directory: string) => {
    const sources = [context, ...related()]
    const registered = sources.flatMap((source) => source.projects.list().flatMap(
      (project) => historyDirectoryKey(project.worktree) === key ? [{ project, source }] : [],
    ))
    if (!registered.length) context.projects.close(directory)
    registered.forEach(({ project, source }) => source.projects.close(project.worktree))
  }
  createEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (!alive || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void queries.invalidateQueries({ queryKey, refetchType: "active" })
        void queries.invalidateQueries({ queryKey: projectQueryKey, refetchType: "active" })
        void queries.invalidateQueries({ queryKey: unreadQueryKey, refetchType: "active" })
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
      onScroll={(event) => {
        if (!props.visible || !state.recentOpen || !history.hasNextPage || history.isFetching || history.isError) return
        const list = event.currentTarget
        if (list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop < 120)
          void history.fetchNextPage({ cancelRefetch: false })
      }}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-action="history-projects"], [data-action="history-recent"]')
        )
          setState("motion", true)
      }}
    >
      {props.projectsHeader?.(() => directoryOrder().some(projectUnread))}
      <div class="web-history-projects" inert={!props.grouped} aria-hidden={!props.grouped}>
        <div>
          <Show when={projectsOpened()}>
            <For each={directoryOrder()}>
              {(directory, index) => (
                <>
                  <Show when={
                    preferences.projectSections[directory] &&
                    preferences.projectSections[directoryOrder()[index() - 1]] !== preferences.projectSections[directory]
                  }>
                    <div class="web-history-section">{preferences.projectSections[directory]}</div>
                  </Show>
                  <DirectoryHistory
                    directory={directory}
                    project={projects().get(directory)}
                    paths={directories().get(directory)?.paths ?? []}
                    context={context}
                    server={key}
                    queryKey={queryKey}
                    seed={populated().get(directory) ?? []}
                    deleted={state.deleted}
                    pinned={preferences.pinned}
                    onPin={(id) => setPreferences("pinned", id, (value) => !value)}
                    expanded={preferences.expandedByUser[directory] ?? false}
                    unread={projectUnread(directory)}
                    visible={props.visible && !!props.grouped}
                    currentSessionID={props.currentSessionID}
                    current={historyDirectoryKey(currentDirectory() ?? "") === directory}
                    onToggle={() => {
                      const open = !preferences.expandedByUser[directory]
                      setPreferences("expandedByUser", directory, open)
                      if (open) notices().forEach(source => source.project.markNoticesViewed(directory))
                    }}
                    projectPinned={!!preferences.pinnedProjects[directory]}
                    onPinProject={() => setPreferences("pinnedProjects", directory, (value) => !value)}
                    section={preferences.projectSections[directory]}
                    sections={sectionNames()}
                    onSection={(section) => setPreferences("projectSections", directory, section)}
                    onRemove={(path) => closeProject(directory, path)}
                    pendingSession={state.pendingSession}
                    onSelectSession={selectSession}
                    onNavigate={props.onNavigate}
                    onArchive={(id) => setState("deleted", id, true)}
                  />
                </>
              )}
            </For>
          </Show>
        </div>
      </div>
      <button
        class="web-history-heading"
        type="button"
        data-action="history-recent"
        aria-expanded={state.recentOpen}
        onClick={() => setState("recentOpen", !state.recentOpen)}
      >
        {language.t("web.sidebar.recent")}
        <span style={{ transform: state.recentOpen ? undefined : "rotate(-90deg)" }}>
          <Icon name="chevron-down" />
        </span>
      </button>
      <div class="web-history-recent" hidden={!state.recentOpen} inert={!state.recentOpen} aria-hidden={!state.recentOpen}>
        <Show when={history.isLoading && !sessions().length}>
          <p class="web-history-message"><WebLoading /></p>
        </Show>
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
                  pending={state.pendingSession === sessionID}
                  onSelectSession={selectSession}
                  onArchive={(id) => setState("deleted", id, true)}
                />
              )}
            </Show>
          )}
        </For>
        <Show when={history.isError}>
          <div class="web-history-message" role="alert">
            <p>{isTransientError(history.error) ? language.t("web.connection.historyFailed") : formatServerError(history.error, language.t)}</p>
            <button
              type="button"
              data-action="history-session-retry"
              onClick={() => void (history.isFetchNextPageError ? history.fetchNextPage() : history.refetch())}
            >
              {language.t("web.connection.retryHistory")}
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
  pending: boolean
  onSelectSession: (session: GlobalSession) => void
  onArchive: (id: string) => void
}) {
  const language = useLanguage()
  const notification = useNotification()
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
  let warmTimer: ReturnType<typeof setTimeout> | undefined
  const stopPreview = () => {
    clearTimeout(hoverTimer)
    clearTimeout(warmTimer)
  }
  const hidePreview = () => {
    stopPreview()
    setState({ hover: false, pointer: false })
  }
  const showPreview = (element: HTMLElement) => {
    stopPreview()
    const rect = (element.closest(".web-history-row") ?? element).getBoundingClientRect()
    setState({
      pointer: true,
      hoverTime: Date.now(),
      left: Math.max(12, Math.min(rect.right + 8, innerWidth - Math.min(320, innerWidth - 24) - 12)),
      top: Math.max(12, Math.min(rect.top, innerHeight - 96)),
    })
    hoverTimer = setTimeout(() => setState("hover", !state.menu), 400)
    warmTimer = setTimeout(() => {
      const context = props.context
      const session = props.session
      const selected = context.sync.session
      if (state.menu || session.id === props.currentSessionID || selected.data.message[session.id] !== undefined) return
      if (historyPreviewRequests.has(context)) return
      if (!selected.peek(session.id)) selected.remember(session)
      const requested = selected.prefetch(session.id)
      historyPreviewRequests.set(context, requested)
      const finish = () => historyPreviewRequests.delete(context)
      void requested.then(finish, finish)
    }, 120)
  }
  createEffect(() => {
    if (!state.pointer) return
    window.addEventListener("scroll", hidePreview, true)
    window.addEventListener("resize", hidePreview)
    onCleanup(() => {
      stopPreview()
      window.removeEventListener("scroll", hidePreview, true)
      window.removeEventListener("resize", hidePreview)
    })
  })
  onCleanup(stopPreview)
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
        aria-busy={props.pending || undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          hidePreview()
          props.onSelectSession(props.session)
        }}
      >
        <span class="web-history-title">{displayTitle()}</span>
        <Show when={unread()}>
          <span class="web-unread-dot" role="status" aria-label={language.t("web.session.unread")} />
        </Show>
        <Show when={busy() || props.pending}>
          <span class="web-running-ring" role="status" aria-label={language.t(props.pending ? "common.loading" : "ui.sessionTurn.status.thinking")} />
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
  project?: LocalProject
  paths: string[]
  context: ServerCtx
  server: ServerConnection.Key
  queryKey: readonly unknown[]
  seed: GlobalSession[]
  deleted: Record<string, boolean>
  pinned: Record<string, boolean | undefined>
  onPin: (id: string) => void
  expanded: boolean
  unread: boolean
  current: boolean
  visible: boolean
  currentSessionID?: string
  onToggle: () => void
  projectPinned: boolean
  onPinProject: () => void
  section?: string
  sections: string[]
  onSection: (section: string | undefined) => void
  onRemove: (directory: string) => void
  pendingSession?: string
  onSelectSession: (session: GlobalSession) => void
  onNavigate: () => void
  onArchive: (id: string) => void
}) {
  const language = useLanguage()
  const tabs = useTabs()
  const id = createUniqueId()
  const location = useLocation()
  const picker = useDirectoryPicker()
  const queries = useQueryClient()
  const ownership = createSessionOwnership(() => `${props.server}:${location.pathname}${location.search}`)
  const openDraft = (directory: string) => {
    if (!props.project || historyDirectoryKey(props.project.worktree) !== historyDirectoryKey(directory))
      props.context.projects.open(directory)
    props.context.projects.touch(directory)
    tabs.newDraft({ server: props.server, directory }, undefined, { fresh: true })
    props.onNavigate()
  }
  const path = () => props.project?.worktree ?? props.paths[0]
  const pathQuery = () => loadPathQuery(props.context.sdk.scope, path() ?? null, props.context.sdk.client)
  // Directory probes can start a full workspace runtime. Browse saved chats
  // without probing every row; check availability on a deliberate new-chat action.
  const availability = useQuery(() => ({ ...pathQuery(), enabled: false }))
  const [checkingPath, setCheckingPath] = createStore({ pending: false })
  const newSession = async () => {
    const directory = path()
    if (!directory || checkingPath.pending) return
    const owner = ownership.capture()
    setCheckingPath("pending", true)
    const status = await queries.fetchQuery({ ...pathQuery(), staleTime: 15_000 })
      .then((data) => data.directoryStatus)
      .catch(() => "unavailable" as const)
      .finally(() => setCheckingPath("pending", false))
    if (!owner.current()) return
    if (!status || status === "available") return openDraft(directory)
    void picker({
      server: props.context.sdk.server,
      title: language.t("command.project.open"),
      onSelect: (result) => {
        const selected = Array.isArray(result) ? result[0] : result
        if (selected && owner.current()) openDraft(selected)
      },
    })
  }
  const [sources, setSources] = createStore<Record<string, DirectoryHistoryPage | undefined>>({})
  const expanded = () => props.expanded
  const [state, setState] = createStore({ count: 5, present: expanded(), height: 0, details: false })
  createEffect(() => {
    if (!props.visible) setState("details", false)
  })
  const historyOpened = createMemo<boolean>((opened) => opened || expanded(), false)
  let content: HTMLDivElement | undefined
  let toggle!: HTMLButtonElement
  createEffect(on(expanded, (open) => {
    if (open) {
      setState("present", true)
      return
    }
    // Let an in-flight height transition finish before releasing the rows.
    // With reduced motion or a hidden sidebar there is nothing to wait for.
    queueMicrotask(() => {
      if (expanded()) return
      const transitions = content?.getAnimations() ?? []
      void Promise.allSettled(transitions.map(transition => transition.finished)).then(() => {
        if (!expanded() && !content?.getAnimations().length) setState("present", false)
      })
    })
  }))
  const histories = createMemo(() => props.paths.flatMap((path) => sources[path] ?? []))
  const loading = () => histories().some((source) => source.loading)
  const failed = () => histories().find((source) => source.failed)
  const next = () => histories().find((source) => source.hasNext)
  const fetching = () => histories().some((source) => source.fetching)
  const sessions = createMemo(() =>
    !historyOpened() && !state.details ? props.seed :
    mergeHistory([...props.seed, ...histories().flatMap((source) => source.sessions)], props.context, props.deleted)
      .filter((session) => historyDirectoryKey(session.directory) === props.directory)
      .sort((a, b) => Number(!!props.pinned[b.id]) - Number(!!props.pinned[a.id])),
  )
  const byID = createMemo(() => new Map(sessions().map((session) => [session.id, session])))
  const project = () => ({ worktree: path() ?? "", expanded: false, ...props.project })
  const title = () => project().name || path()?.split(/[\\/]/).filter(Boolean).at(-1) || path() || ""
  const archiveProject = async () => {
    const items = new Map<string, GlobalSession>()
    const signal = new AbortController().signal
    // Read all pages before archiving so updating their timestamps cannot
    // change which conversations the remaining cursors enumerate.
    for (const path of props.paths) {
      let cursor: HistoryCursor | undefined
      do {
        const page = await loadHistoryPage(props.context.sdk.client, path, cursor, signal)
        page.sessions.forEach((session) => items.set(session.id, session))
        cursor = page.next
      } while (cursor)
    }
    const failures: unknown[] = []
    const client = props.context.sdk.client
    for (const session of items.values()) {
      await archiveHomeSession({
        server: props.server,
        session,
        update: (input) => client.session.update(input, { throwOnError: true }),
        remove: () => props.onArchive(session.id),
        onError: (error) => failures.push(error),
      })
    }
    void queries.invalidateQueries({ queryKey: props.queryKey })
    void queries.invalidateQueries({ queryKey: ["web-session-search", props.server] })
    if (failures.length) throw failures[0]
  }

  return (
    <>
      <For each={historyOpened() || state.details ? props.paths : []}>
        {(directory) => (
          <DirectoryHistorySource
            directory={directory}
            client={props.context.sdk.client}
            queryKey={props.queryKey}
            enabled={props.visible && (expanded() || state.details)}
            onChange={(source) => setSources(directory, source)}
          />
        )}
      </For>
      <Show when={props.paths.length}>
        <section
          class="web-history-directory"
          data-component="web-history-directory"
          data-directory={props.directory}
          data-directory-missing={availability.data?.directoryStatus === "missing"}
        >
          <div class="web-history-directory-heading">
            <button
              ref={toggle}
              class="web-history-directory-toggle"
              type="button"
              data-action="history-directory-toggle"
              data-active={props.current}
              title={path()}
              aria-expanded={expanded()}
              aria-controls={id}
              onClick={props.onToggle}
            >
              <svg
                class="web-project-folder"
                data-open={expanded()}
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.15"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path class="web-project-folder-closed" d="M2 5A1.4 1.4 0 0 1 3.4 3.6H6l1.6 1.6h5A1.4 1.4 0 0 1 14 6.6v4.8a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 11.4Z M2.1 7.3h11.8" />
                <path class="web-project-folder-open" d="M2 11.4V5A1.4 1.4 0 0 1 3.4 3.6H6l1.6 1.6h4.2a1.4 1.4 0 0 1 1.4 1.4v.7 M2 11.4l1.4-3.3a1.4 1.4 0 0 1 1.3-.8h8.7a1 1 0 0 1 .9 1.4l-1.2 3a1.5 1.5 0 0 1-1.4 1.1H3.4A1.4 1.4 0 0 1 2 11.4Z" />
              </svg>
              <span>{title()}</span>
              <Show when={props.unread}>
                <span class="web-unread-dot" role="status" aria-label={language.t("web.session.unread")} />
              </Show>
            </button>
            <WebProjectActions
              anchor={() => toggle}
              context={props.context}
              project={project()}
              name={title()}
              pinned={props.projectPinned}
              onPin={props.onPinProject}
              section={props.section}
              sections={props.sections}
              onSection={props.onSection}
              onRemove={() => props.onRemove(project().worktree)}
              onArchive={archiveProject}
              onNew={() => void newSession()}
              newPending={checkingPath.pending}
              details={state.details}
              onDetails={(open) => setState("details", open)}
              countFailed={!!failed()}
              count={histories().length && !loading() && !failed() ? sessions().length : undefined}
              more={!!next()}
            />
          </div>
          <div
            ref={content}
            id={id}
            class="web-history-directory-sessions"
            style={{ height: expanded() ? state.height + "px" : "0px" }}
            inert={!expanded()}
            aria-hidden={!expanded()}
          >
            <Show when={state.present}>
              <div class="web-history-directory-rows" ref={(node) => {
                const measure = () => setState("height", node.offsetHeight)
                const observer = new ResizeObserver(measure)
                observer.observe(node)
                measure()
                onCleanup(() => observer.disconnect())
              }}>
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
                          pending={props.pendingSession === sessionID}
                          onSelectSession={props.onSelectSession}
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
              </div>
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
    staleTime: 15_000,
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
    sessions: (response.data ?? []).filter((session) =>
      directory === undefined || historyDirectoryKey(session.directory) === historyDirectoryKey(directory),
    ),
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
