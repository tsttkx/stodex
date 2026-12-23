import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, onMount, Show, Suspense, untrack, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useQueryClient } from "@tanstack/solid-query"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { Mark } from "@stodex-ai/ui/logo"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useTabs } from "@/context/tabs"
import { useLayout } from "@/context/layout"
import { useWebHomeWorkspace } from "@/pages/web-home-workspace"
import { usePlatform } from "@/context/platform"
import { useGlobal } from "@/context/global"
import { PermissionProvider } from "@/context/permission"
import { ServerConnection, useServer } from "@/context/server"
import { ServerSDKProvider } from "@/context/server-sdk"
import { ServerSyncProvider } from "@/context/server-sync"
import { deepLinkEvent, drainPendingDeepLinks, parseLibraryTableDeepLink } from "@/pages/layout/deep-links"
import { legacySessionServer, parseServerKey, sessionHref } from "@/utils/session-route"
import { webAgentMain } from "@/utils/web-agent-main"
import { Persist, persisted } from "@/utils/persist"
import { registerTitlebarSlot, Titlebar, type TitlebarUpdate } from "./titlebar"
import { WebAgents } from "./web-agents"
import { WebSessionHistory } from "./web-session-history"
import { WebResizeHandle } from "./web-resize-handle"
import { WebSessionLoading } from "./web-session-loading"
import { WebApplicationLoading } from "./web-application-loading"
import { useDirectoryPicker } from "./directory-picker"
import { CanvasActivityContext, createCanvasActivity, type CanvasActivity } from "./workbench/canvas-data"
import { useWorkbenchText } from "./workbench/copy"
import { WorkbenchIcon } from "./workbench/icon"
import { personalLibraryQuery } from "./workbench/personal-library"
import { isWorkbenchPage, WorkbenchPresentation, type WorkbenchPage } from "./workbench/presentation"
import "./workbench/canvas-activity.css"
import "./web-layout.css"
import "./web-messages.css"

const ActivityCenter = lazy(() => import("./web-activity-center"))
const PluginMarket = lazy(() => import("./plugin-market/page"))
const AgentManager = lazy(() => import("./dialog-web-agent-manager"))
const SettingsPage = lazy(() => import("./settings-v2/dialog-settings-v2").then(module => ({ default: module.SettingsPage })))
const Library = lazy(() => import("./workbench/page"))

export function WebLayout(props: ParentProps<{ update: TitlebarUpdate }>) {
  onMount(() => {
    // Message virtualization must not invalidate body-wide relational selectors.
    document.documentElement.setAttribute("data-web-layout", "")
    document.body.setAttribute("data-web-layout", "")
    onCleanup(() => {
      document.documentElement.removeAttribute("data-web-layout")
      document.body.removeAttribute("data-web-layout")
    })
  })
  const language = useLanguage()
  const queryClient = useQueryClient()
  const workbenchText = useWorkbenchText()
  const platform = usePlatform()
  const nativeToolbar = () =>
    platform.platform === "desktop" && (platform.os === "windows" || platform.os === "macos")
  const command = useCommand()
  const pickDirectory = useDirectoryPicker()
  const dialog = useDialog()
  const tabs = useTabs()
  const layout = useLayout()
  const homeWorkspace = useWebHomeWorkspace()
  const global = useGlobal()
  const server = useServer()
  const navigate = useNavigate()
  const location = useLocation()
  // Keep the reference columns on laptop widths; use a drawer on smaller screens.
  const [query, setQuery] = useSearchParams<{
    activity?: string
    settingsTab?: string
    marketPlugin?: string
    draftId?: string
    directory?: string
    workbenchItem?: string
    workbenchTable?: string
    workbenchDirectory?: string
    workbenchCreate?: string
    libraryLocal?: string
  }>()
  const activityPage = (value?: string) => {
    if (value === "status") return "usage"
    if (value === "tasks" || value === "session-tasks" || value === "usage" || value === "stats") return value
  }
  const [mounted, setMounted] = createStore<Partial<Record<WorkbenchPage, symbol>>>({})
  const displayed = createMemo<string | undefined>((previous) => {
    const requested = query.activity
    if (!isWorkbenchPage(requested) || mounted[requested]) return requested
    if (!previous && location.pathname === "/") return requested
    if (isWorkbenchPage(previous) && !mounted[previous]) return requested
    return previous
  })
  const mount = (page: WorkbenchPage) => {
    const owner = Symbol()
    setMounted(page, owner)
    onCleanup(() => {
      if (untrack(() => mounted[page]) === owner) setMounted(page, undefined)
    })
  }
  const activity = () => activityPage(query.activity)
  const visibleActivity = () => activityPage(displayed())
  const pendingWorkbench = () => isWorkbenchPage(query.activity) && query.activity !== displayed() ? query.activity : undefined
  const applicationPage = () => !!visibleActivity() || ["agents", "project-agents", "settings", "plugins", "library", "workflows", "experience"].includes(displayed() ?? "")
  const openPluginMarket = () => {
    close()
    setQuery({ activity: "plugins", marketPlugin: undefined, libraryLocal: undefined }, { scroll: false, replace: !!query.activity })
  }
  const showActivity = (view?: ReturnType<typeof activity>) => {
    setState("open", false)
    setQuery({ activity: view, marketPlugin: undefined, libraryLocal: undefined }, { scroll: false, replace: !!activity() })
  }
  const home = () => {
    setState("agents", false)
    close()
    setQuery({ activity: undefined, marketPlugin: undefined, workbenchItem: undefined, workbenchTable: undefined, workbenchDirectory: undefined, workbenchCreate: undefined, libraryLocal: undefined }, { scroll: false, replace: !!query.activity })
  }
  const compact = createMediaQuery("(max-width: 1023px)")
  const [state, setState] = createStore({
    open: false,
    agents: false,
    grouped: false,
    width: window.innerWidth,
    navigationWidth: undefined as number | undefined,
    mainHref: undefined as string | undefined,
  })
  const [preferences, setPreferences] = persisted(
    Persist.window("web-navigation"),
    createStore({ collapsed: false, width: 0 }),
  )
  let container!: HTMLDivElement
  createResizeObserver(
    () => container,
    ({ width }) => setState("width", width),
  )
  const navigationMax = () => Math.min(480, state.width * 0.4)
  const navigationWidth = () =>
    Math.min(
      navigationMax(),
      Math.max(240, state.navigationWidth ?? (preferences.width || (state.width < 1280 ? 280 : 348))),
    )
  let navigation!: HTMLElement
  let main!: HTMLDivElement
  let conversation!: HTMLDivElement
  const reducedMotion = createMediaQuery("(prefers-reduced-motion: reduce)")
  const motion = {
    main: undefined as Animation | undefined,
    sidebar: undefined as Animation | undefined,
    conversation: undefined as Animation | undefined,
  }
  onCleanup(() => {
    motion.main?.cancel()
    motion.sidebar?.cancel()
    motion.conversation?.cancel()
  })
  const motionTiming = { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
  const showSidebar = (slide = false) => {
    const sidebar = navigation.querySelector<HTMLElement>(".web-session-sidebar")
    motion.sidebar = sidebar?.animate(
      slide ? [{ opacity: 0, transform: "translateX(-8px)" }, { opacity: 1, transform: "none" }]
        : [{ opacity: 0.65 }, { opacity: 1 }],
      motionTiming,
    )
  }
  createEffect(on(applicationPage, (standalone) => {
    motion.conversation?.cancel()
    motion.sidebar?.cancel()
    motion.main?.cancel()
    if (standalone || reducedMotion()) return
    motion.conversation = conversation.animate(
      [{ opacity: 0.65 }, { opacity: 1 }],
      motionTiming,
    )
    if (!compact() && !preferences.collapsed) showSidebar()
  }, { defer: true }))
  const close = () => setState("open", false)
  const toggle = () => {
    if (applicationPage()) return
    if (compact()) return setState("open", !state.open)
    const before = main.getBoundingClientRect().left
    motion.main?.cancel()
    motion.sidebar?.cancel()
    setPreferences("collapsed", !preferences.collapsed)
    if (reducedMotion()) return
    // Reflow the conversation once, then animate its offset on the compositor.
    const offset = before - main.getBoundingClientRect().left
    motion.main = main.animate([{ transform: `translateX(${offset}px)` }, { transform: "none" }], motionTiming)
    if (!preferences.collapsed) showSidebar(true)
  }
  const search = async () => {
    const connection = agentServer()
    if (!connection) return
    const key = ServerConnection.key(connection)
    const { DialogWebSessionSearch } = await import("./dialog-web-session-search")
    if (agentServer() !== connection) return
    close()
    const directory = activityDirectory()
    const sessionID = currentSessionID()
    if (sessionID && !directory) return
    const draftID = query.draftId
    dialog.show(() => (
      <DialogWebSessionSearch
        connection={connection}
        directory={directory}
        sessionID={sessionID}
        draftID={draftID}
        openDirectory={() => {
          pickDirectory({
            server: connection,
            title: language.t("web.search.openFolder"),
            start: directory,
            onSelect: (result) => {
              const selected = Array.isArray(result) ? result[0] : result
              if (!selected || agentServer() !== connection) return
              const target = global.ensureServerCtx(connection)
              target.projects.open(selected)
              target.projects.touch(selected)
              tabs.newDraft({ server: key, directory: selected }, "")
            },
          })
        }}
        current={() => {
          const current = agentServer()
          return !!current && ServerConnection.key(current) === key && activityDirectory() === directory
        }}
      />
    ))
  }
  const newSession = () => {
    setState("agents", false)
    setState("mainHref", undefined)
    command.trigger("tab.new")
    close()
  }

  const agentServer = createMemo(() => {
    if (location.pathname === "/") return homeWorkspace.connection()
    const current = server.current
    const target = /^\/server\/([^/]+)/.exec(location.pathname)
    if (location.pathname.startsWith("/server/")) {
      const key = parseServerKey(target?.[1])
      return key ? server.list.find((item) => ServerConnection.key(item) === key) : undefined
    }
    if (location.pathname === "/new-session") {
      const id = new URLSearchParams(location.search).get("draftId")
      const draft = tabs.store.find((tab) => tab.type === "draft" && tab.draftID === id)
      return draft ? server.list.find((item) => ServerConnection.key(item) === draft.server) : undefined
    }
    const legacy = /^\/[^/]+\/session\/([^/]+)$/.exec(location.pathname)
    if (!legacy || !current) return current
    const key = legacySessionServer(
      tabs.store.filter((tab) => tab.type === "session"),
      legacy[1],
      ServerConnection.key(current),
    )
    return server.list.find((item) => ServerConnection.key(item) === key)
  })
  const currentSessionID = createMemo(() => {
    const route = layout.route()
    return route.type === "session" ? route.sessionId : undefined
  })
  const activityDirectory = () => {
    if (location.pathname === "/") return homeWorkspace.directory()
    const connection = agentServer()
    if (!connection) return
    const id = currentSessionID()
    if (id) return global.ensureServerCtx(connection).sync.session.data.info[id]?.directory
    const draft = tabs.store.find((tab) => tab.type === "draft" && tab.draftID === query.draftId && tab.server === ServerConnection.key(connection))
    if (draft?.type === "draft") return draft.directory
    const route = layout.route()
    return route.type === "dir-new-sesssion" ? route.dir : query.directory
  }
  const baseServer = createMemo(() => server.list.find((item) => item.type === "sidecar" && item.variant === "base"))
  // Session workers may have their own port. Personal management belongs to
  // the selected installation, including when history or a draft is still loading.
  const managementServer = createMemo(() => {
    const current = agentServer()
    const primary = baseServer() ?? server.current
    if (!current || !primary || current === primary) return current ?? primary
    const related = global.webSessions.related(global.ensureServerCtx(primary).sdk)
    return related.some(host => ServerConnection.key(host) === ServerConnection.key(current)) ? primary : current
  })
  const managingContext = createMemo(() => {
    const connection = managementServer()
    return connection && global.ensureServerCtx(connection)
  })
  const libraryServer = createMemo(() =>
    // Native table links are issued only by the local library, even over a remote chat.
    query.libraryLocal === "1" ? baseServer() : managementServer(),
  )
  // A restored draft briefly has no tab while persistence hydrates. Its route
  // still owns navigation. Never substitute a different server for that tab.
  const resolvingRoute = () => location.pathname === "/" || (location.pathname === "/new-session" && !tabs.ready())
  const openedLibrary = createMemo<ServerConnection.Any | undefined>((previous) =>
    query.activity === "library" ? libraryServer() : previous,
  )
  const openedShared = createMemo<ServerConnection.Any | undefined>((previous) =>
    query.activity === "workflows" || query.activity === "experience" ? managementServer() : previous,
  )
  const prepareLibrary = (connection: ServerConnection.Any) =>
    queryClient.prefetchQuery(personalLibraryQuery(global.ensureServerCtx(connection).sdk))
  // The first click used to wait behind all of the session's startup requests.
  // Warm only the local directory. Lists and project imports still require an open library.
  createEffect(() => {
    if (platform.platform !== "desktop" || !server.ready()) return
    const connection = libraryServer()
    if (!connection || !ServerConnection.builtin(connection)) return
    void prepareLibrary(connection)
    const idle = window.requestIdleCallback(() => void Library.preload())
    onCleanup(() => window.cancelIdleCallback(idle))
  })
  createEffect(on(openedLibrary, (connection) => {
    if (connection) void prepareLibrary(connection)
  }))
  const [tableLink, setTableLink] = createSignal<ReturnType<typeof parseLibraryTableDeepLink>>()
  onMount(() => {
    if (platform.platform !== "desktop") return
    const receive = () => {
      const urls = drainPendingDeepLinks(window, (url) => url.startsWith("stodex://open-table?"))
      const next = urls.map(parseLibraryTableDeepLink).findLast((link) => !!link)
      if (next) setTableLink(next)
    }
    receive()
    window.addEventListener(deepLinkEvent, receive)
    onCleanup(() => window.removeEventListener(deepLinkEvent, receive))
  })
  createEffect(() => {
    const link = tableLink()
    if (!link || !server.ready()) return
    const connection = baseServer()
    if (!connection) return
    setTableLink(undefined)
    close()
    setQuery({
      activity: "library",
      marketPlugin: undefined,
      workbenchItem: link.item,
      workbenchTable: link.table,
      workbenchDirectory: link.project,
      workbenchCreate: undefined,
      libraryLocal: "1",
    }, { scroll: false })
  })
  const [canvasState, setCanvasState] = createSignal<CanvasActivity>()
  createEffect(on([agentServer, activityDirectory], ([server, directory]) => {
    if (!server || !directory) return setCanvasState(undefined)
    const sdk = global.ensureServerCtx(server).sdk
    setCanvasState(createCanvasActivity(sdk.ensureDirSdkContext(directory), sdk, currentSessionID))
  }))
  const canvasActivity = () => {
    const state = canvasState()
    const server = agentServer()
    if (state && server && state.sdk.directory === activityDirectory() && state.sdk.scope === global.ensureServerCtx(server).sdk.scope)
      return state
  }
  const historyServer = createMemo<ServerConnection.Any | undefined>((previous) => {
    const current = agentServer()
    if (!previous || !current) return current ?? previous
    const key = ServerConnection.key(current)
    if (ServerConnection.key(previous) === key) return previous
    return global.webSessions
      .related(global.ensureServerCtx(previous).sdk)
      .some((connection) => ServerConnection.key(connection) === key)
      ? previous
      : current
  })

  const createProject = async () => {
    const connection = agentServer()
    if (!connection) return
    const pathname = location.pathname
    const search = location.search
    const current = () => agentServer() === connection && location.pathname === pathname && location.search === search
    const { DialogWebCreateProject } = await import("./dialog-web-create-project")
    if (!current()) return
    const context = global.ensureServerCtx(connection)
    dialog.show(() => (
      <DialogWebCreateProject
        server={context.sdk}
        start={context.sync.session.data.info[currentSessionID() ?? ""]?.directory ?? ""}
        current={current}
        save={async (directory, name) => {
          if (!current()) return
          context.sync.project.meta(directory, { name })
          context.projects.open(directory)
          context.projects.touch(directory)
          setState("grouped", true)
          tabs.newDraft({ server: ServerConnection.key(connection), directory }, undefined, { fresh: true })
          close()
        }}
      />
    ))
  }

  command.register("web.agents.open", () => [
    {
      id: "web.activity.plugins",
      title: language.t("web.market.title"),
      hidden: true,
      onSelect: openPluginMarket,
    },
    {
      id: "web.project.create",
      title: language.t("web.project.create"),
      disabled: !agentServer(),
      hidden: true,
      onSelect: () => void createProject(),
    },
    {
      id: "sidebar.toggle",
      title: language.t("command.sidebar.toggle"),
      category: language.t("command.category.view"),
      keybind: "mod+b",
      onSelect: toggle,
    },
    ...(["usage", "tasks", "session-tasks", "stats"] as const).map((page) => ({
      id: `web.activity.${page}`,
      title: language.t(page.includes("tasks") ? "web.activity.tasks" : "web.activity.usage"),
      hidden: true,
      onSelect: () => showActivity(page),
    })),
    {
      id: "web.agents.open",
      title: language.t("web.agents.title"),
      hidden: true,
      onSelect: () => {
        setState("agents", true)
        setPreferences("collapsed", false)
        if (compact()) setState("open", true)
      },
    },
    {
      id: "web.sessions.search",
      title: language.t("home.sessions.search.placeholder"),
      keybind: "mod+shift+k",
      onSelect: () => void search(),
    },
  ])

  createEffect(() => {
    if (!state.agents) return
    setState("mainHref", undefined)
    const pathname = location.pathname
    const target = /^\/server\/([^/]+)\/session\/([^/]+)$/.exec(pathname)
    const legacy = /^\/[^/]+\/session\/([^/]+)$/.exec(pathname)
    const sessionID = target?.[2] ?? legacy?.[1]
    const connection = agentServer()
    if (!connection || !sessionID) return
    const key = ServerConnection.key(connection)
    const owner = { alive: true }
    onCleanup(() => {
      owner.alive = false
    })
    const sync = global.ensureServerCtx(connection).sync
    void webAgentMain(sessionID, sync.session.resolve)
      .then((main) => {
        if (owner.alive && main && location.pathname === pathname) setState("mainHref", sessionHref(key, main.id))
      })
      .catch(() => {
        // A removed or unreachable source has no valid return target. Reopening
        // Agents retries the persisted lineage instead of linking to the child.
      })
  })

  createEffect(() => {
    if (!compact() || !state.open) return
    const trigger = document.activeElement
    const controls = () =>
      [...navigation.querySelectorAll<HTMLElement>('button, a[href], input, [tabindex="0"]')].filter(
        (item) => item.tabIndex >= 0 && !item.hasAttribute("disabled") && item.getClientRects().length > 0,
      )
    controls()[0]?.focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || dialog.active) return
      if (event.target instanceof Element && event.target.closest("[data-kb-top-layer]")) return
      if (event.key === "Escape") {
        event.preventDefault()
        close()
        return
      }
      if (event.key !== "Tab") return
      const items = controls()
      const target = event.shiftKey ? items.at(-1) : items[0]
      const edge = event.shiftKey ? items[0] : items.at(-1)
      if (document.activeElement !== edge && navigation.contains(document.activeElement)) return
      event.preventDefault()
      target?.focus()
    }
    window.addEventListener("keydown", keydown)
    onCleanup(() => {
      window.removeEventListener("keydown", keydown)
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    })
  })

  return (
    <CanvasActivityContext.Provider value={canvasActivity}>
    <WorkbenchPresentation.Provider value={{ activity: displayed, mount }}>
    <div ref={container} data-component="web-layout" data-sidebar-collapsed={preferences.collapsed} data-application-page={applicationPage()}>
      <Show when={compact() && state.open && !applicationPage()}>
        <div class="web-navigation-backdrop" onClick={close} aria-hidden="true" />
      </Show>
      <aside
        ref={navigation}
        class="web-navigation"
        style={{ width: applicationPage() ? "52px" : !compact() && !preferences.collapsed ? `${navigationWidth()}px` : undefined }}
        data-open={state.open}
        role={compact() && !applicationPage() ? "dialog" : undefined}
        aria-modal={compact() && state.open && !applicationPage() ? true : undefined}
        aria-label={language.t("sidebar.nav.projectsAndSessions")}
        inert={compact() && !state.open && !applicationPage()}
      >
        <nav class="web-rail" aria-label="Stodex">
          <button class="web-brand" type="button" aria-label={language.t("command.session.new")} onClick={newSession}>
            <Mark class="w-5 h-6" />
          </button>
          <IconButtonV2
            data-action="activity-home"
            icon={<InterfaceIcon name={applicationPage() ? "house" : "house-filled"} size={20} />}
            size="large" variant="ghost-muted" aria-label={language.t("home.title")} title={language.t("home.title")}
            aria-pressed={!query.activity} onClick={home}
          />
          <IconButtonV2
            data-action="agent-manager"
            icon={<InterfaceIcon name="users-round" size={20} />}
            size="large"
            variant="ghost-muted"
            aria-pressed={query.activity === "agents" || query.activity === "project-agents"}
            aria-label={language.t("web.agents.manager.title")}
            title={language.t("web.agents.manager.command")}
            disabled={!managementServer() && !resolvingRoute()}
            onClick={() => {
              close()
              setQuery({ activity: "agents", marketPlugin: undefined }, { scroll: false, replace: !!query.activity })
            }}
          />
          <IconButtonV2 data-action="activity-plugins" icon={<InterfaceIcon name="layout-grid" size={20} />}
            size="large" variant="ghost-muted" aria-pressed={query.activity === "plugins"}
            title={language.t("web.market.title")} aria-label={language.t("web.market.title")}
            onPointerEnter={() => void PluginMarket.preload()} onFocus={() => void PluginMarket.preload()}
            onClick={openPluginMarket} />
          <IconButtonV2 data-action="activity-usage" icon={<InterfaceIcon name="chart-column" size={20} />}
            size="large" variant="ghost-muted" aria-pressed={activity() === "usage" || activity() === "stats"}
            title={language.t("web.activity.usage")} aria-label={language.t("web.activity.usage")}
            disabled={!managementServer() && !resolvingRoute()} onClick={() => showActivity("usage")} />
          <For each={["library", "workflows", "experience"] as const}>
            {(page) => <div class="canvas-rail-wrap"><IconButtonV2 data-action={`activity-${page}`} size="large" variant="ghost-muted"
              icon={<WorkbenchIcon name={page} size={20} />}
              onPointerEnter={() => void Library.preload()} onFocus={() => void Library.preload()}
              aria-label={language.t(`web.workspace.${page}`)} title={page === "workflows" ? [
                language.t("web.workspace.workflows"),
                canvasActivity()?.runningCount() && `${workbenchText("canvasRunningWorkflows")} ${canvasActivity()?.runningCount()}`,
                canvasActivity()?.unread() && workbenchText("canvasUnread"),
              ].filter(Boolean).join(" · ") : language.t(`web.workspace.${page}`)} aria-pressed={query.activity === page}
               disabled={!resolvingRoute() && !(page === "library" ? libraryServer() : managementServer())} onClick={() => {
                close()
                 if (page === "library" && query.activity === page) return
                 setQuery({ activity: page, marketPlugin: undefined, workbenchItem: undefined, workbenchTable: undefined, workbenchDirectory: undefined, workbenchCreate: undefined, libraryLocal: undefined }, { scroll: false, replace: !!query.activity })
              }} />
              <Show when={page === "workflows" && canvasActivity()}>
                {(activity) => <>
                  <Show when={activity().runningCount()}>{(count) => <span class="canvas-rail-badge" role="status" title={`${workbenchText("canvasRunningWorkflows")} ${count()}`} aria-label={`${workbenchText("canvasRunningWorkflows")} ${count()}`}>{count() > 99 ? "99+" : count()}</span>}</Show>
                  <Show when={activity().unread()}><span class="canvas-unread" role="status" aria-label={workbenchText("canvasUnread")} /></Show>
                </>}
              </Show>
            </div>}
          </For>
          <div class="flex-1" />
          <IconButtonV2
            data-action="activity-settings"
            icon={<Icon name="settings-gear" />}
            size="large"
            variant="ghost-muted"
            aria-label={language.t("sidebar.settings")}
            aria-pressed={query.activity === "settings"}
            onClick={() => {
              close()
              setQuery({ activity: "settings", marketPlugin: undefined }, { scroll: false, replace: !!query.activity })
            }}
          />
        </nav>
        <div class="web-session-sidebar" style={{ display: state.agents || applicationPage() ? "none" : undefined }}>
          <div class="web-sidebar-heading">
            <span>Stodex</span>
            <div class="flex-1" />
            <IconButtonV2
              icon={<Icon name="magnifying-glass" />}
              variant="ghost-muted"
              aria-label={language.t("home.sessions.search.placeholder")}
              title={language.t("home.sessions.search.placeholder")}
              onClick={() => void search()}
            />
            <Show when={!nativeToolbar()}>
              <IconButtonV2
                icon={<Icon name="sidebar-right" />}
                variant="ghost-muted"
                aria-label={language.t("command.sidebar.toggle")}
                title={language.t("command.sidebar.toggle")}
                aria-expanded={compact() ? state.open : !preferences.collapsed}
                onClick={toggle}
              />
            </Show>
            <Show when={compact()}>
              <IconButtonV2
                icon={<Icon name="close" />}
                variant="ghost-muted"
                aria-label={language.t("common.close")}
                onClick={close}
              />
            </Show>
          </div>
          <div class="web-sidebar-actions">
            <button
              class="web-nav-action"
              type="button"
              onClick={() => {
                command.trigger("tab.new")
                close()
              }}
            >
              <Icon name="edit" />
              <span>{language.t("command.session.new")}</span>
            </button>
          </div>
          {/* Keep history mounted when a session changes execution ports. */}
          <WebSessionHistory
            projectsHeader={(hasUnread) => (
              <div class="web-projects-heading">
                <button
                  class="web-nav-action web-projects-toggle"
                  type="button"
                  data-action="history-projects"
                  aria-expanded={state.grouped}
                  onClick={() => setState("grouped", !state.grouped)}
                >
                  <span>{language.t("web.sidebar.projects")}</span>
                  <span style={{ transform: state.grouped ? undefined : "rotate(-90deg)" }}>
                    <Icon name="chevron-down" />
                  </span>
                  <Show when={hasUnread()}>
                    <span class="web-unread-dot" role="status" aria-label={language.t("web.session.unread")} />
                  </Show>
                  <Show
                    when={(() => {
                      const connection = agentServer()
                      return (
                        connection &&
                        Object.values(global.ensureServerCtx(connection).sync.session.data.session_status).some(
                          (status) => status.type === "busy" || status.type === "retry",
                        )
                      )
                    })()}
                  >
                    <span
                      class="web-running-ring"
                      role="status"
                      aria-label={language.t("ui.sessionTurn.status.thinking")}
                    />
                  </Show>
                </button>

                <IconButtonV2
                  icon={<Icon name="plus" />}
                  variant="ghost-muted"
                  aria-label={language.t("web.project.create")}
                  data-action="web-project-create"
                  onClick={() => void createProject()}
                />
              </div>
            )}
            connection={historyServer()}
            grouped={state.grouped}
            currentSessionID={currentSessionID()}
            directory={activityDirectory() ?? (currentSessionID() ? null : undefined)}
            visible={!state.agents && !applicationPage() && (compact() ? state.open : !preferences.collapsed)}
            onNavigate={() => { close(); if (activity()) showActivity() }}
          />
        </div>
        <Show when={state.agents && !applicationPage()}>
          <WebAgents
            connection={agentServer()}
            mainHref={state.mainHref}
            visible={compact() ? state.open : !preferences.collapsed}
            onNavigate={close}
          />
        </Show>
        <Show when={!compact() && !preferences.collapsed && !applicationPage()}>
          <WebResizeHandle
            label={language.t("sidebar.nav.projectsAndSessions")}
            size={navigationWidth()}
            min={240}
            max={navigationMax()}
            onResize={(width) => setState("navigationWidth", width)}
            onEnd={() => {
              if (state.navigationWidth === undefined) return
              setPreferences("width", state.navigationWidth)
              setState("navigationWidth", undefined)
            }}
          />
        </Show>
      </aside>
      <div ref={main} class="web-main" aria-busy={query.activity !== displayed() || undefined} inert={compact() && state.open && !applicationPage()}>
        <div ref={conversation} class="web-conversation-surface" style={{
          visibility: applicationPage() ? "hidden" : undefined,
          position: applicationPage() ? "absolute" : undefined,
          width: applicationPage() ? `${state.width - (compact() ? 0 : preferences.collapsed ? 52 : navigationWidth())}px` : undefined,
          left: applicationPage() && !compact() && !preferences.collapsed ? `${navigationWidth() - 52}px` : undefined,
        }} inert={applicationPage()} aria-hidden={applicationPage() ? "true" : undefined}>
        <Titlebar
          update={props.update}
          navigation={{
            mount: () => undefined,
            expanded: () => !applicationPage() && (compact() ? state.open : !preferences.collapsed),
            toggle,
            onNavigate: close,
          }}
        />
        <div class="relative flex flex-1 min-h-0 min-w-0">
          <main class="flex-1 min-h-0 min-w-0 overflow-x-hidden flex flex-col items-start contain-strict">
            <Suspense
              fallback={
                <Show when={currentSessionID()}>
                  <WebSessionLoading />
                </Show>
              }
            >
              {props.children}
            </Suspense>
          </main>
          <div id="stodex-web-browser-sidebar" ref={registerTitlebarSlot} />
        </div>
        </div>
        <div id="stodex-web-application-surface" style={{ display: applicationPage() && !visibleActivity() ? "block" : "none" }}>
          <Show when={(displayed() === "agents" || displayed() === "settings") && managingContext()} keyed>{ctx =>
            <ServerSDKProvider server={() => ctx.sdk.server}><ServerSyncProvider server={() => ctx.sdk.server}>
              <div class="web-standalone-page" data-page={displayed()}>
                <Suspense fallback={<WebApplicationLoading />}>
                  <Show when={displayed() === "agents"}>
                    <Show when={ctx.sync.data.path.config} keyed fallback={<WebApplicationLoading />}>{directory =>
                      <AgentManager userDirectory={directory} onClose={home} />
                    }</Show>
                  </Show>
                  <Show when={displayed() === "settings"}>
                    <Show when={agentServer() ?? ctx.sdk.server} keyed>{server =>
                      <PermissionProvider settings={global.ensureServerCtx(server)}>
                        <SettingsPage sessionID={agentServer() ? currentSessionID() : undefined} projectDirectory={activityDirectory()} defaultValue={query.settingsTab} onClose={home} />
                      </PermissionProvider>
                    }</Show>
                  </Show>
                </Suspense>
              </div>
            </ServerSyncProvider></ServerSDKProvider>
          }</Show>
          <Show when={displayed() === "plugins"}>
            <div class="web-standalone-page" data-page="plugins">
              <Suspense fallback={<WebApplicationLoading />}>
                <PluginMarket connection={managementServer()} directory={activityDirectory()} />
              </Suspense>
            </div>
          </Show>
          <Show when={(displayed() === "agents" || displayed() === "settings") && !managingContext() || (displayed() === "library" && !openedLibrary())}>
            <WebApplicationLoading library={displayed() === "library"} />
          </Show>
          <Show when={openedShared()} keyed>{(connection) => {
            const pages = createMemo<("workflows" | "experience")[]>((previous = []) => {
              const current = query.activity
              return (current === "workflows" || current === "experience") && !previous.includes(current) ? [...previous, current] : previous
            })
            return <ServerSDKProvider server={() => connection}><ServerSyncProvider server={() => connection}>
              <For each={pages()}>{(page) =>
                <div class="web-standalone-page" data-workbench-page={page} style={{ display: displayed() === page ? undefined : "none" }} inert={query.activity !== page}>
                  <Suspense fallback={<WebApplicationLoading />}>
                    <Library page={page} active={query.activity === page} hostDirectory={() => connection === managementServer() ? activityDirectory() : undefined}
                      hostSessionID={() => connection === managementServer() ? currentSessionID() : undefined} onClose={home} />
                  </Suspense>
                </div>
              }</For>
            </ServerSyncProvider></ServerSDKProvider>
          }}</Show>
          <Show when={openedLibrary()} keyed>
            {(connection) => (
              <ServerSDKProvider server={() => connection}>
                <ServerSyncProvider server={() => connection}>
                  <div class="web-standalone-page" data-workbench-page="library" style={{ display: displayed() === "library" ? undefined : "none" }} inert={query.activity !== "library"}>
                    <Suspense fallback={<WebApplicationLoading library />}>
                      <Library page="library" active={query.activity === "library"}
                        hostDirectory={() => connection === managementServer() ? activityDirectory() : undefined}
                        hostSessionID={() => connection === managementServer() ? currentSessionID() : undefined}
                        onClose={home} />
                    </Suspense>
                  </div>
                </ServerSyncProvider>
              </ServerSDKProvider>
            )}
          </Show>
        </div>
        <Show when={visibleActivity() && (visibleActivity() === "usage" || visibleActivity() === "stats" ? managementServer() : agentServer())} keyed>
          {(connection) => <div class="web-activity-surface" inert={query.activity !== displayed()}>
            <Suspense fallback={<WebApplicationLoading />}>
              <div class="web-standalone-page">
                <ActivityCenter page={visibleActivity()!} connection={connection} sessionID={currentSessionID()}
                  directory={activityDirectory()}
                  onPage={showActivity} onClose={() => showActivity()} />
              </div>
            </Suspense>
          </div>}
        </Show>
        <Show when={pendingWorkbench()}>
          {(page) => <div class="web-workbench-pending" role="status">
            {language.t(`web.workspace.${page()}`)} · {language.t("common.loading")}…
          </div>}
        </Show>
      </div>
    </div>
    </WorkbenchPresentation.Provider>
    </CanvasActivityContext.Provider>
  )
}
