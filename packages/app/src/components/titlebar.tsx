import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { WebLoading } from "@/components/web-loading"
import { webDirectoryStatus } from "@/utils/web-directory-status"
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { Icon } from "@stodex-ai/ui/icon"
import { Button } from "@stodex-ai/ui/button"
import { Tooltip, TooltipKeybind } from "@stodex-ai/ui/tooltip"
import { useTheme } from "@stodex-ai/ui/theme/context"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { Icon as IconV2 } from "@stodex-ai/ui/v2/icon"
import { KeybindV2 } from "@stodex-ai/ui/v2/keybind-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"

import { LayoutRoute, useLayout } from "@/context/layout"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { WindowsAppMenu } from "./windows-app-menu"
import { applyPath, backPath, forwardPath } from "./titlebar-history"
import { TitlebarTabStrip } from "@/components/titlebar-tab-strip"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { readSessionTabsRemovedDetail, SESSION_TABS_REMOVED_EVENT } from "@/components/titlebar-session-events"
import { useGlobal } from "@/context/global"
import { ServerConnection, useServer } from "@/context/server"
import { tabKey, useTabs } from "@/context/tabs"
import "./titlebar.css"
import { newTabTooltipKeybind } from "./command-tooltip-keybind"
import { useDirectoryPicker } from "./directory-picker"
import { useWebSessionTitle } from "./use-web-session-title"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { DesktopToolbar, DesktopUpdate } from "./desktop-toolbar"

type TauriDesktopWindow = {
  startDragging?: () => Promise<void>
  toggleMaximize?: () => Promise<void>
}

type TauriThemeWindow = {
  setTheme?: (theme?: "light" | "dark" | null) => Promise<void>
}

type TauriApi = {
  window?: {
    getCurrentWindow?: () => TauriDesktopWindow
  }
  webviewWindow?: {
    getCurrentWebviewWindow?: () => TauriThemeWindow
  }
}

const tauriApi = () => (window as unknown as { __TAURI__?: TauriApi }).__TAURI__
const currentDesktopWindow = () => tauriApi()?.window?.getCurrentWindow?.()
const currentThemeWindow = () => tauriApi()?.webviewWindow?.getCurrentWebviewWindow?.()
const legacyTitlebarHeight = 40
const v2TitlebarHeight = 36
const minTitlebarZoom = 0.25
const windowsControlsBaseWidth = 138 // 3 native Windows caption buttons at 46px each.

export type TitlebarUpdate = {
  version: () => string | undefined
  installing: () => boolean
  install: () => void
}

const [titlebarSlots, setTitlebarSlot] = createStore<Record<string, HTMLElement | undefined>>({})

export function registerTitlebarSlot(element: HTMLElement) {
  const id = element.id
  setTitlebarSlot(id, element)
  onCleanup(() => {
    if (titlebarSlots[id] === element) setTitlebarSlot(id, undefined)
  })
}

export function useTitlebarRightMount(id = "stodex-titlebar-right") {
  return () => titlebarSlots[id]
}

export function Titlebar(props: {
  update?: TitlebarUpdate
  navigation?: {
    mount: () => HTMLElement | undefined
    expanded: () => boolean
    toggle: () => void
    onNavigate: () => void
  }
}) {
  const layout = useLayout()
  const platform = usePlatform()
  const command = useCommand()
  const language = useLanguage()
  const settings = useSettings()
  const theme = useTheme()
  const server = useServer()
  const navigate = useNavigate()
  const location = useLocation()
  const params = useParams()
  const useV2Titlebar = createMemo(() => settings.general.newLayoutDesigns())
  const mobile = createMediaQuery("(max-width: 767px)")
  const bottom = createMemo(
    () => !props.navigation && useV2Titlebar() && mobile() && settings.general.mobileTitlebarPosition() === "bottom",
  )

  const mac = createMemo(() => !isWebInterface(platform) && platform.platform === "desktop" && platform.os === "macos")
  const windows = createMemo(
    () => !isWebInterface(platform) && platform.platform === "desktop" && platform.os === "windows",
  )
  const electronWindows = createMemo(() => windows() && !tauriApi())
  const linux = createMemo(
    () => !isWebInterface(platform) && platform.platform === "desktop" && platform.os === "linux",
  )
  const web = createMemo(() => isWebInterface(platform))
  const nativeToolbar = () =>
    web() && platform.platform === "desktop" && (platform.os === "windows" || platform.os === "macos")
  const [toolbarMount, setToolbarMount] = createSignal<HTMLElement | null>(null)
  onMount(() => {
    if (nativeToolbar()) setToolbarMount(document.getElementById("stodex-desktop-toolbar"))
  })
  const zoom = () => platform.webviewZoom?.() ?? 1
  const titlebarZoom = () => (windows() ? Math.max(zoom(), minTitlebarZoom) : zoom())
  const counterZoom = () => (windows() && titlebarZoom() < 1 ? 1 / titlebarZoom() : 1)
  const minHeight = () => {
    const height = useV2Titlebar() ? v2TitlebarHeight : legacyTitlebarHeight
    if (mac()) return `${height / zoom()}px`
    if (windows()) return `${height / Math.min(titlebarZoom(), 1)}px`
    return undefined
  }
  const windowsControlsWidth = () => `${windowsControlsBaseWidth / Math.max(titlebarZoom(), 1)}px`

  const [history, setHistory] = createStore({
    stack: [] as string[],
    index: 0,
    action: undefined as "back" | "forward" | undefined,
  })

  const path = () => `${location.pathname}${location.search}${location.hash}`
  const creating = createMemo(() => {
    const route = layout.route()
    if (route.type === "draft" || route.type === "dir-new-sesssion") return true
    if (!params.dir) return false
    if (params.id) return false
    const parts = location.pathname.replace(/\/+$/, "").split("/")
    return parts.at(-1) === "session"
  })

  createEffect(() => {
    const current = path()

    untrack(() => {
      const next = applyPath(history, current)
      if (next === history) return
      setHistory(next)
    })
  })

  const canBack = createMemo(() => history.index > 0)
  const canForward = createMemo(() => history.index < history.stack.length - 1)
  const hasProjects = createMemo(() => layout.projects.list().length > 0)
  const nav = createMemo(() => (useV2Titlebar() ? settings.general.showNavigation() : true))
  const updateState = createMemo<TitlebarUpdatePillState>(() => {
    const installing = props.update?.installing() ?? false
    const version = props.update?.version()
    return {
      visible: version !== undefined || installing,
      installing,
      label: "Update",
      ariaLabel: language.t("toast.update.action.installRestart"),
      title: version ? `Update ${version}` : undefined,
      onInstall: () => props.update?.install(),
    }
  })
  const v2RightState = createMemo<TitlebarV2RightState>(() => ({
    update: updateState(),
  }))

  const back = () => {
    const next = backPath(history)
    if (!next) return
    setHistory(next.state)
    navigate(next.to)
  }

  const forward = () => {
    const next = forwardPath(history)
    if (!next) return
    setHistory(next.state)
    navigate(next.to)
  }

  command.register(() => [
    {
      id: "common.goBack",
      title: language.t("common.goBack"),
      category: language.t("command.category.view"),
      keybind: "mod+[",
      onSelect: back,
    },
    {
      id: "common.goForward",
      title: language.t("common.goForward"),
      category: language.t("command.category.view"),
      keybind: "mod+]",
      onSelect: forward,
    },
  ])

  const getWin = () => {
    if (platform.platform !== "desktop") return
    return currentDesktopWindow()
  }

  createEffect(() => {
    if (platform.platform !== "desktop") return

    const scheme = theme.colorScheme()
    const value = scheme === "system" ? null : scheme

    const win = currentThemeWindow()
    if (!win?.setTheme) return

    void win.setTheme(value).catch(() => undefined)
  })

  const interactive = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false

    const selector =
      "button, a, input, textarea, select, option, [role='button'], [role='menuitem'], [contenteditable='true'], [contenteditable='']"

    return !!target.closest(selector)
  }

  const drag = (e: MouseEvent) => {
    if (platform.platform !== "desktop") return
    if (e.buttons !== 1) return
    if (interactive(e.target)) return

    const win = getWin()
    if (!win?.startDragging) return

    e.preventDefault()
    void win.startDragging().catch(() => undefined)
  }

  const maximize = (e: MouseEvent) => {
    if (platform.platform !== "desktop") return
    if (interactive(e.target)) return
    if (e.target instanceof Element && e.target.closest("[data-tauri-decorum-tb]")) return

    const win = getWin()
    if (!win?.toggleMaximize) return

    e.preventDefault()
    void win.toggleMaximize().catch(() => undefined)
  }

  return (
    <header
      data-slot={useV2Titlebar() ? "titlebar-v2" : undefined}
      data-web-new-session={web() && creating() ? "" : undefined}
      classList={{
        "shrink-0 relative flex flex-row": true,
        "h-9 bg-v2-background-bg-deep overflow-visible": useV2Titlebar(),
        "h-10 bg-background-base overflow-hidden": !useV2Titlebar(),
        "order-last": bottom(),
      }}
      style={{
        "min-height": minHeight(),
        // Keep native macOS traffic lights clear even when the desktop window is narrow.
        "padding-left": mac() ? `${84 / zoom()}px` : 0,
        width: electronWindows() ? `env(titlebar-area-width, calc(100vw - ${windowsControlsWidth()}))` : undefined,
        "max-width": electronWindows()
          ? `env(titlebar-area-width, calc(100vw - ${windowsControlsWidth()}))`
          : undefined,
        "align-self": electronWindows() ? "flex-start" : undefined,
      }}
      data-tauri-drag-region
      onMouseDown={drag}
      onDblClick={maximize}
    >
      <Show when={toolbarMount()}>
        {(mount) => (
          <Portal mount={mount()}>
            <div class="desktop-toolbar-row">
              <DesktopToolbar
                canBack={canBack()}
                canForward={canForward()}
                back={back}
                forward={forward}
                sidebar={props.navigation}
              />
              <DesktopUpdate />
            </div>
          </Portal>
        )}
      </Show>
      <Switch>
        <Match when={useV2Titlebar()}>
          {(_) => {
            const layout = useLayout()
            const global = useGlobal()
            const pickDirectory = useDirectoryPicker()
            const directoryPickerOwnership = createSessionOwnership(() =>
              JSON.stringify([path(), layout.home.selection().server, layout.home.selection().directory]),
            )

            const tabs = useTabs()
            const tabsStore = tabs.store
            const tabsStoreActions = tabs
            const [sessionRequest] = createResource(
              () => {
                const route = layout.route()
                if (route.type !== "session") return undefined
                const conn = global.servers
                  .list()
                  .find((item) => ServerConnection.key(item) === (route.server ?? server.key))
                return conn
                  ? {
                      server: ServerConnection.key(conn),
                      sessionID: route.sessionId,
                      sdk: global.ensureServerCtx(conn).sdk,
                    }
                  : undefined
              },
              ({ server, sessionID, sdk }) =>
                sdk.client.session
                  .get({ sessionID })
                  .then((x) => ({ server, sessionID, data: x.data }))
                  .catch(() => ({ server, sessionID, data: undefined })),
            )
            const session = createMemo(() => {
              const route = layout.route()
              const response = sessionRequest()
              if (route.type !== "session" || !response) return
              if (response.server !== (route.server ?? server.key) || response.sessionID !== route.sessionId) return
              return response.data?.id === route.sessionId ? response.data : undefined
            })
            const pickNewDirectory = (conn: ServerConnection.Any) => {
              const owner = directoryPickerOwnership.capture()
              const target = global.ensureServerCtx(conn)
              pickDirectory({
                server: conn,
                title: language.t("command.project.open"),
                onSelect: (result) => {
                  const directory = Array.isArray(result) ? result[0] : result
                  if (!directory || !owner.current()) return
                  target.projects.open(directory)
                  target.projects.touch(directory)
                  tabs.newDraft({ server: ServerConnection.key(conn), directory }, "")
                },
              })
            }
            const openDraft = (key: ServerConnection.Key, directory: string) => {
              const conn = global.servers.list().find((item) => ServerConnection.key(item) === key)
              if (web() && conn && directory) {
                const target = global.ensureServerCtx(conn)
                // Reuse a known path result; opening Home must not probe every
                // project or start directory services just to create a draft.
                const cached = target.sync.cachedPath(directory)
                const status = cached && webDirectoryStatus(cached, directory)
                if (status && status !== "available") return pickNewDirectory(conn)
              }
              tabs.newDraft({ server: key, directory }, "")
            }
            const [pendingDraft, setPendingDraft] = createStore<{
              request?: { server: ServerConnection.Key; sessionID: string; path: string }
            }>({})
            createEffect(() => {
              const pending = pendingDraft.request
              if (!pending) return
              const route = layout.route()
              if (
                path() !== pending.path ||
                route.type !== "session" ||
                route.sessionId !== pending.sessionID ||
                (route.server ?? server.key) !== pending.server
              ) {
                setPendingDraft("request", undefined)
                return
              }
              const response = sessionRequest()
              if (
                sessionRequest.loading ||
                response?.server !== pending.server ||
                response.sessionID !== pending.sessionID
              )
                return
              const activeSession = session()
              if (!activeSession?.directory) {
                setPendingDraft("request", undefined)
                return
              }
              const conn = global.servers.list().find((item) => ServerConnection.key(item) === pending.server)
              if (!conn) return
              const [child] = global.ensureServerCtx(conn).sync.child(activeSession.directory)
              const status = webDirectoryStatus(child.path, activeSession.directory)
              if (!status) return
              setPendingDraft("request", undefined)
              untrack(() =>
                status === "available"
                  ? tabs.newDraft({ server: pending.server, directory: activeSession.directory }, "")
                  : pickNewDirectory(conn),
              )
            })
            const headingContext = createMemo(() => {
              const route = layout.route()
              if (route.type !== "session") return
              const conn = global.servers
                .list()
                .find((item) => ServerConnection.key(item) === (route.server ?? server.key))
              return conn ? global.ensureServerCtx(conn) : undefined
            })
            const headingSession = createMemo(() => {
              const route = layout.route()
              if (route.type !== "session") return
              return (
                headingContext()?.sync.session.peek(route.sessionId) ??
                (session()?.id === route.sessionId ? session() : undefined)
              )
            })
            const headingTitle = useWebSessionTitle(headingSession, headingContext)
            const managingAgents = () => new URLSearchParams(location.search).get("activity") === "agents"
            const headingText = () =>
              managingAgents()
                ? language.t("web.agents.manager.title")
                : (headingTitle() ??
                  (layout.route().type === "session"
                    ? ""
                    : creating() || web()
                      ? language.t("command.session.new")
                      : language.t("home.title")))
            const headingDirectory = createMemo(() => {
              if (managingAgents()) return
              if (!props.navigation) return
              const directory = headingSession()?.directory
              const ctx = headingContext()
              if (!directory || !ctx) return
              const [child] = ctx.sync.child(directory)
              const status = webDirectoryStatus(child.path, directory)
              if (status && status !== "available") return language.t("web.directory.unavailable.title")
              return directory.split(/[\\/]/).filter(Boolean).at(-1)
            })
            createEffect(() => {
              if (web()) document.title = headingText() || "Stodex"
            })

            const matchRoute = (route: LayoutRoute) => {
              if (route.type === "home") return
              if (route.type === "draft") {
                return tabsStore.find((item) => item.type === "draft" && item.draftID === route.draftID)
              }
              if (route.type === "session") {
                const main = tabsStore.find(
                  (item) =>
                    item.type === "session" && item.server === route.server && item.sessionId === route.sessionId,
                )
                if (main) return main
                const s = session()
                if (s?.parentID) {
                  const parentID = s.parentID
                  const parent = tabsStore.find(
                    (item) => item.type === "session" && item.server === route.server && item.sessionId === parentID,
                  )
                  if (parent) return parent
                }
              }
            }

            const currentTab = () => matchRoute(layout.route())
            const visibleTabs = () => (props.navigation ? tabsStore.filter((tab) => tab.type === "session") : tabsStore)

            createEffect(() => {
              const route = layout.route()
              if (!tabs.ready()) return
              const tab = currentTab()
              if (tab) {
                tabs.remember(tab)
                return
              }

              if (route.type === "session") {
                const s = session()
                if (!s) return
                const sessionId = s.parentID ?? s.id
                const next = { server: route.server ?? server.key, sessionId }
                tabsStoreActions.addSessionTab(next)
              }
            })

            makeEventListener(window, SESSION_TABS_REMOVED_EVENT, (event) => {
              const detail = readSessionTabsRemovedDetail(event)
              if (!detail) return
              tabsStoreActions.removeSessions(detail)
            })

            const openNewTab = () => {
              const route = layout.route()
              // A session deep link already has an intended project. Keep one
              // click until its own metadata loads instead of falling back to
              // another project or opening the first-use directory picker.
              if (web() && route.type === "session") {
                if (pendingDraft.request?.path === path()) return
                setPendingDraft("request", {
                  server: route.server ?? server.key,
                  sessionID: route.sessionId,
                  path: path(),
                })
                return
              }
              const activeSession = session()
              if (route.type === "session" && activeSession) {
                tabs.newDraft({ server: route.server ?? server.key, directory: activeSession.directory }, "")
                return
              }

              const activeTab = currentTab()
              if (activeTab?.type === "draft") {
                openDraft(activeTab.server, activeTab.directory)
                return
              }

              if (route.type === "home") {
                const selection = layout.home.selection()
                const conn = global.servers.list().find((item) => ServerConnection.key(item) === selection.server)
                const project = conn
                  ? global
                      .ensureServerCtx(conn)
                      .projects.list()
                      .find((item) => item.worktree === selection.directory)
                  : undefined
                if (conn && project) {
                  openDraft(ServerConnection.key(conn), project.worktree)
                  return
                }
                const recent = tabsStore.findLast((tab) =>
                  tab.type === "draft" ? !!tab.directory : !!tabs.info[tabKey(tab)]?.directory,
                )
                const directory =
                  recent?.type === "draft" ? recent.directory : recent && tabs.info[tabKey(recent)]?.directory
                if (recent && directory) {
                  openDraft(recent.server, directory)
                  return
                }
              }

              const current = layout.projects.list()[0]
              if (current) {
                openDraft(server.key, current.worktree)
                return
              }

              const fallback = global.servers.list().flatMap((conn) => {
                const project = global.ensureServerCtx(conn).projects.list()[0]
                return project ? [{ server: ServerConnection.key(conn), project }] : []
              })[0]
              if (!fallback) {
                if (!web()) {
                  command.trigger("project.open")
                  return
                }
                const conn = server.current ?? global.servers.list()[0]
                if (!conn) return
                pickNewDirectory(conn)
                return
              }

              openDraft(fallback.server, fallback.project.worktree)
            }
            const toggleHome = () => {
              const current = currentTab()
              if (web()) {
                openNewTab()
                return
              }
              tabs.toggleHome({ home: layout.route().type === "home", current })
            }

            command.register("titlebar-home", () => [
              {
                id: "home.toggle",
                title: language.t("home.title"),
                category: language.t("command.category.view"),
                keybind: "mod+b",
                hidden: true,
                onSelect: toggleHome,
              },
            ])

            command.register("tabs", () => {
              const current = currentTab()

              return [
                ...(nativeToolbar()
                  ? [
                      {
                        id: "project.open",
                        title: language.t("command.project.open"),
                        category: language.t("command.category.project"),
                        keybind: "mod+o",
                        onSelect: () => {
                          const route = layout.route()
                          const key = "server" in route && route.server ? route.server : server.key
                          const connection = global.servers
                            .list()
                            .find((connection) => ServerConnection.key(connection) === key)
                          if (connection) pickNewDirectory(connection)
                        },
                      },
                    ]
                  : []),
                {
                  id: "tab.new",
                  category: "tab",
                  title: language.t("command.session.new"),
                  keybind: web() ? undefined : "mod+t",
                  hidden: true,
                  onSelect: openNewTab,
                },
                current && {
                  id: "tab.close",
                  category: "tab",
                  title: language.t("command.tab.close"),
                  keybind: "mod+w",
                  hidden: true,
                  onSelect: () => {
                    tabsStoreActions.closeTab(tabsStore.findIndex((tab) => current === tab))
                  },
                },
                {
                  id: "tab.reopenClosed",
                  category: language.t("command.category.file"),
                  title: language.t("command.tab.reopenClosed"),
                  keybind: "mod+shift+t",
                  onSelect: () => tabsStoreActions.reopenClosedTab(),
                },
                {
                  id: `tab.prev`,
                  category: "tab",
                  title: "",
                  keybind: `mod+option+ArrowLeft,ctrl+shift+tab`,
                  hidden: true,
                  onSelect: () => {
                    const items = visibleTabs()
                    const index = items.findIndex((tab) => tab === currentTab())
                    if (index === -1 && !props.navigation) return
                    const next = items[(index <= 0 ? items.length : index) - 1]
                    if (next) tabs.select(next)
                  },
                },
                {
                  id: `tab.next`,
                  category: "tab",
                  title: "",
                  keybind: `mod+option+ArrowRight,ctrl+tab`,
                  hidden: true,
                  onSelect: () => {
                    const items = visibleTabs()
                    const index = items.findIndex((tab) => tab === currentTab())
                    if (index === -1 && !props.navigation) return
                    const next = items[(index + 1) % items.length]
                    if (next) tabs.select(next)
                  },
                },
              ].filter((v) => v !== undefined)
            })

            const [tabsAreOverflowing, setTabsAreOverflowing] = createSignal(false)
            const strip = () => (
              <TitlebarTabStrip
                tabs={visibleTabs()}
                currentTab={currentTab}
                vertical={!!props.navigation}
                forceTruncate={tabsAreOverflowing()}
                onOverflowChange={setTabsAreOverflowing}
                onNavigate={(tab, el) => {
                  tabs.select(tab)
                  el?.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" })
                  props.navigation?.onNavigate()
                }}
                onClose={(tab) => {
                  const index = tabsStore.findIndex((item) => tabKey(item) === tabKey(tab))
                  if (index !== -1) tabsStoreActions.closeTab(index)
                }}
                onReorder={(keys) =>
                  tabsStoreActions.reorder(
                    props.navigation ? [...keys, ...tabsStore.filter((tab) => tab.type === "draft").map(tabKey)] : keys,
                  )
                }
              />
            )

            return (
              <div
                class="h-full flex-1 overflow-hidden flex flex-row items-center gap-1.5 px-2 md:pr-3"
                classList={{
                  "pt-2": !bottom(),
                  "pb-2": bottom(),
                  "md:pl-2": mac(),
                  "md:pl-4": !mac(),
                }}
              >
                <Show when={!props.navigation}>
                  <ChannelIndicator />
                </Show>
                <Show when={props.navigation}>
                  {(navigation) => (
                    <>
                      <Show when={!nativeToolbar()}>
                        <IconButtonV2
                          icon={<IconV2 name="menu" />}
                          variant="ghost-muted"
                          size="large"
                          aria-label={language.t("sidebar.menu.toggle")}
                          aria-expanded={navigation().expanded()}
                          onClick={navigation().toggle}
                        />
                      </Show>
                      <div class="web-conversation-heading">
                        <span>
                          {headingText() || (headingSession()
                            ? language.t("command.session.new")
                            : sessionRequest.loading
                            ? <WebLoading />
                            : language.t("web.connection.failed"))}
                        </span>
                        <Show when={!managingAgents() && headingSession()?.directory}>
                          <small title={headingSession()?.directory}>{headingDirectory()} · Stodex</small>
                        </Show>
                      </div>
                    </>
                  )}
                </Show>
                <Show when={windows() || linux()}>
                  <WindowsAppMenu command={command} platform={platform} variant="v2" />
                </Show>
                <Show when={!props.navigation}>
                  <TooltipV2
                    placement="bottom"
                    value={
                      <>
                        {language.t("home.title")}
                        <KeybindV2 keys={command.keybindParts("home.toggle")} variant="neutral" />
                      </>
                    }
                    class="shrink-0"
                  >
                    <IconButtonV2
                      type="button"
                      variant="ghost-muted"
                      size="large"
                      class="!w-9 shrink-0"
                      icon={<IconV2 name="grid-plus" />}
                      state={layout.route().type === "home" ? "pressed" : undefined}
                      onClick={toggleHome}
                      aria-label={language.t("home.title")}
                      aria-pressed={layout.route().type === "home"}
                    />
                  </TooltipV2>
                </Show>
                <Show when={props.navigation} fallback={strip()}>
                  {(navigation) => (
                    <Show when={navigation().mount()}>{(mount) => <Portal mount={mount()}>{strip()}</Portal>}</Show>
                  )}
                </Show>
                <Show when={!web() && !creating()}>
                  <TooltipV2
                    placement="bottom"
                    value={
                      <>
                        {language.t("command.session.new")}
                        <KeybindV2 keys={newTabTooltipKeybind(command)} variant="neutral" />
                      </>
                    }
                  >
                    <IconButtonV2
                      type="button"
                      variant="ghost-muted"
                      size="large"
                      class="shrink-0"
                      icon={<IconV2 name="plus" />}
                      onClick={openNewTab}
                      aria-label={language.t("command.session.new")}
                    />
                  </TooltipV2>
                </Show>
                <div class="flex-1" />
                <TitlebarV2Right state={v2RightState()} />
                <Show when={props.navigation}>
                  <div id="stodex-workbench-header" ref={registerTitlebarSlot} />
                </Show>
                <Show when={windows() && !electronWindows()}>
                  <div data-tauri-decorum-tb class="flex flex-row" />
                </Show>
              </div>
            )
          }}
        </Match>
        <Match when>
          <div
            class="grid h-full min-h-full w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center"
            style={{ zoom: counterZoom() }}
          >
            <div
              classList={{
                "flex items-center min-w-0": true,
                "pl-2": !mac(),
              }}
            >
              <Show when={windows() || linux()}>
                <WindowsAppMenu command={command} platform={platform} />
              </Show>
              <Show when={mac()}>
                {/*<div class="h-full shrink-0" style={{ width: `${72 / zoom()}px` }} />*/}
                <div class="xl:hidden w-10 shrink-0 flex items-center justify-center">
                  <IconButton
                    icon="menu"
                    variant="ghost"
                    class="titlebar-icon rounded-md"
                    onClick={layout.mobileSidebar.toggle}
                    aria-label={language.t("sidebar.menu.toggle")}
                    aria-expanded={layout.mobileSidebar.opened()}
                  />
                </div>
              </Show>
              <Show when={!mac()}>
                <div class="xl:hidden w-[48px] shrink-0 flex items-center justify-center">
                  <IconButton
                    icon="menu"
                    variant="ghost"
                    class="titlebar-icon rounded-md"
                    onClick={layout.mobileSidebar.toggle}
                    aria-label={language.t("sidebar.menu.toggle")}
                    aria-expanded={layout.mobileSidebar.opened()}
                  />
                </div>
              </Show>
              <div class="flex items-center gap-1 shrink-0">
                <TooltipKeybind
                  class={web() ? "hidden xl:flex shrink-0 ml-14" : "hidden xl:flex shrink-0 ml-2"}
                  placement="bottom"
                  title={language.t("command.sidebar.toggle")}
                  keybind={command.keybind("sidebar.toggle")}
                >
                  <Button
                    variant="ghost"
                    class="group/sidebar-toggle titlebar-icon w-8 h-6 p-0 box-border"
                    onClick={layout.sidebar.toggle}
                    aria-label={language.t("command.sidebar.toggle")}
                    aria-expanded={layout.sidebar.opened()}
                  >
                    <Icon size="small" name={layout.sidebar.opened() ? "sidebar-active" : "sidebar"} />
                  </Button>
                </TooltipKeybind>
                <div class="hidden xl:flex items-center shrink-0">
                  <Show when={params.dir}>
                    <div
                      class="flex items-center shrink-0 w-8 mr-1"
                      aria-hidden={layout.sidebar.opened() ? "true" : undefined}
                    >
                      <div
                        class="transition-opacity"
                        classList={{
                          "opacity-100 duration-120 ease-out": !layout.sidebar.opened(),
                          "opacity-0 duration-120 ease-in delay-0 pointer-events-none": layout.sidebar.opened(),
                        }}
                      >
                        <TooltipKeybind
                          placement="bottom"
                          title={language.t("command.session.new")}
                          keybind={command.keybind("session.new")}
                          openDelay={800}
                        >
                          <Button
                            variant="ghost"
                            class="titlebar-icon w-8 h-6 p-0 box-border"
                            disabled={layout.sidebar.opened()}
                            tabIndex={layout.sidebar.opened() ? -1 : undefined}
                            onClick={() => {
                              if (!params.dir) return
                              navigate(`/${params.dir}/session`)
                            }}
                            aria-label={language.t("command.session.new")}
                            aria-current={creating() ? "page" : undefined}
                          >
                            <IconV2 name="edit" size="small" />
                          </Button>
                        </TooltipKeybind>
                      </div>
                    </div>
                  </Show>
                  <div
                    class="flex items-center shrink-0"
                    classList={{
                      "-translate-x-[36px]": layout.sidebar.opened() && !!params.dir,
                      "duration-180 ease-out": !layout.sidebar.opened(),
                      "duration-180 ease-in": layout.sidebar.opened(),
                    }}
                  >
                    <Show when={hasProjects() && nav()}>
                      <div class="flex items-center gap-0 transition-transform">
                        <Tooltip placement="bottom" value={language.t("common.goBack")} openDelay={800}>
                          <Button
                            variant="ghost"
                            icon="chevron-left"
                            class="titlebar-icon w-6 h-6 p-0 box-border"
                            disabled={!canBack()}
                            onClick={back}
                            aria-label={language.t("common.goBack")}
                          />
                        </Tooltip>
                        <Tooltip placement="bottom" value={language.t("common.goForward")} openDelay={800}>
                          <Button
                            variant="ghost"
                            icon="chevron-right"
                            class="titlebar-icon w-6 h-6 p-0 box-border"
                            disabled={!canForward()}
                            onClick={forward}
                            aria-label={language.t("common.goForward")}
                          />
                        </Tooltip>
                      </div>
                    </Show>
                    <div id="stodex-titlebar-left" class="flex items-center gap-3 min-w-0 px-2" />
                    <ChannelIndicator />
                  </div>
                </div>
              </div>
            </div>

            <div class="min-w-0 flex items-center justify-center pointer-events-none">
              <div
                id="stodex-titlebar-center"
                class="pointer-events-auto min-w-0 flex justify-center w-fit max-w-full"
              />
            </div>

            <div
              classList={{
                "flex items-center min-w-0 justify-end": true,
                "pr-2": !windows(),
              }}
              data-tauri-drag-region
              onMouseDown={drag}
            >
              <div id="stodex-titlebar-right" ref={registerTitlebarSlot} class="flex items-center gap-1 shrink-0 justify-end" />
              <Show when={windows()}>
                {!tauriApi() && <div class="shrink-0" style={{ width: windowsControlsWidth() }} />}
                <div data-tauri-decorum-tb class="flex flex-row" />
              </Show>
            </div>
          </div>
        </Match>
      </Switch>
    </header>
  )
}

type TitlebarUpdatePillState = {
  visible: boolean
  installing: boolean
  label: string
  ariaLabel: string
  title?: string
  onInstall: () => void
}

type TitlebarV2RightState = {
  update: TitlebarUpdatePillState
}

function TitlebarV2Right(props: { state: TitlebarV2RightState }) {
  return (
    <div class="relative z-20 flex shrink-0 items-center justify-end gap-0 overflow-visible">
      <Show when={props.state.update.visible}>
        <TitlebarUpdateIconButton state={props.state.update} />
      </Show>
      <div id="stodex-titlebar-right" ref={registerTitlebarSlot} class="flex shrink-0 items-center justify-end gap-0" />
    </div>
  )
}

function TitlebarUpdateIconButton(props: { state: TitlebarUpdatePillState }) {
  return (
    <div class="group relative mr-3 h-5 w-5 shrink-0 rounded-full bg-v2-background-bg-deep transition-[width] duration-150 ease-out hover:z-30 hover:w-[68px] focus-within:z-30 focus-within:w-[68px] motion-reduce:transition-none">
      <button
        type="button"
        class="absolute right-0 top-0 z-10 flex h-5 w-5 items-center justify-end overflow-hidden rounded-full bg-v2-icon-icon-accent/20 text-v2-icon-icon-accent transition-[width,background-color] duration-150 ease-out group-hover:w-[68px] group-hover:bg-[color-mix(in_srgb,var(--v2-icon-icon-accent)_20%,var(--v2-background-bg-deep))] group-focus-within:w-[68px] group-focus-within:bg-[color-mix(in_srgb,var(--v2-icon-icon-accent)_20%,var(--v2-background-bg-deep))] focus-visible:outline-none disabled:opacity-60 motion-reduce:transition-none"
        onClick={props.state.onInstall}
        disabled={props.state.installing}
        aria-busy={props.state.installing}
        aria-label={props.state.ariaLabel}
      >
        <span class="shrink-0 ml-[8px] mr-px text-[11px] text-v2-text-text-accent [font-weight:530] opacity-0 translate-x-2 motion-safe:transition-all duration-150 ease-out group-hover:opacity-100 group-hover:translate-x-0 group-focus-within:opacity-100 group-focus-within:translate-x-0 motion-reduce:translate-x-0">
          Update
        </span>
        <span class="flex size-5 shrink-0 items-center justify-center">
          <Show
            when={!props.state.installing}
            fallback={<span data-slot="titlebar-update-loader" aria-hidden="true" />}
          >
            <InterfaceIcon name="arrow-down" size={14} />
          </Show>
        </span>
      </button>
    </div>
  )
}

function ChannelIndicator() {
  return (
    <>
      {["beta", "dev"].includes(import.meta.env.VITE_STODEX_CHANNEL) && (
        <div class="bg-icon-interactive-base text-[#FFF] font-medium px-2 rounded-sm uppercase font-mono">
          {import.meta.env.VITE_STODEX_CHANNEL.toUpperCase()}
        </div>
      )}
    </>
  )
}
