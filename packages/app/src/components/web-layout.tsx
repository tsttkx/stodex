import { createEffect, createMemo, For, lazy, onCleanup, onMount, Show, Suspense, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { Mark } from "@stodex-ai/ui/logo"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useNotification } from "@/context/notification"
import { useLanguage } from "@/context/language"
import { useTabs } from "@/context/tabs"
import { useLayout } from "@/context/layout"
import { useGlobal } from "@/context/global"
import { ServerConnection, useServer } from "@/context/server"
import { legacySessionServer, parseServerKey, sessionHref } from "@/utils/session-route"
import { webAgentMain } from "@/utils/web-agent-main"
import { Persist, persisted } from "@/utils/persist"
import { Titlebar, type TitlebarUpdate } from "./titlebar"
import { WebAgents } from "./web-agents"
import { WebSessionHistory } from "./web-session-history"
import { WebResizeHandle } from "./web-resize-handle"
import { WebSessionLoading } from "./web-session-loading"
import "./web-layout.css"
import "./web-messages.css"

const ActivityCenter = lazy(() => import("./web-activity-center"))

export function WebLayout(props: ParentProps<{ update: TitlebarUpdate }>) {
  onMount(() => {
    // Message virtualization must not invalidate body-wide relational selectors.
    document.body.setAttribute("data-web-layout", "")
    onCleanup(() => document.body.removeAttribute("data-web-layout"))
  })
  const language = useLanguage()
  const notification = useNotification()
  const command = useCommand()
  const dialog = useDialog()
  const tabs = useTabs()
  const layout = useLayout()
  const global = useGlobal()
  const server = useServer()
  const navigate = useNavigate()
  const location = useLocation()
  // Keep the reference columns on laptop widths; use a drawer on smaller screens.
  const [query, setQuery] = useSearchParams<{ activity?: string; draftId?: string; directory?: string }>()
  const activity = () => {
    const value = query.activity
    if (value === "status") return "usage"
    if (value === "tasks" || value === "session-tasks" || value === "usage" || value === "stats") return value
  }
  const showActivity = (view?: ReturnType<typeof activity>) => {
    setState("open", false)
    setQuery({ activity: view }, { scroll: false, replace: !!activity() })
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
  const reducedMotion = createMediaQuery("(prefers-reduced-motion: reduce)")
  const motion = { main: undefined as Animation | undefined, sidebar: undefined as Animation | undefined }
  onCleanup(() => {
    motion.main?.cancel()
    motion.sidebar?.cancel()
  })
  const close = () => setState("open", false)
  const toggle = () => {
    if (compact()) return setState("open", !state.open)
    const before = main.getBoundingClientRect().left
    motion.main?.cancel()
    motion.sidebar?.cancel()
    setPreferences("collapsed", !preferences.collapsed)
    if (reducedMotion()) return
    // Reflow the conversation once, then animate its offset on the compositor.
    const offset = before - main.getBoundingClientRect().left
    const options = { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
    motion.main = main.animate([{ transform: `translateX(${offset}px)` }, { transform: "none" }], options)
    const sidebar = navigation.querySelector<HTMLElement>(".web-session-sidebar")
    if (!preferences.collapsed && sidebar)
      motion.sidebar = sidebar.animate(
        [
          { opacity: 0, transform: "translateX(-8px)" },
          { opacity: 1, transform: "none" },
        ],
        options,
      )
  }
  const search = async () => {
    const connection = agentServer()
    if (!connection) return
    const key = ServerConnection.key(connection)
    const { DialogWebSessionSearch } = await import("./dialog-web-session-search")
    if (agentServer() !== connection) return
    close()
    dialog.show(() => (
      <DialogWebSessionSearch
        connection={connection}
        current={() => {
          const current = agentServer()
          return !!current && ServerConnection.key(current) === key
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
    const connection = agentServer()
    if (!connection) return
    const id = currentSessionID()
    if (id) return global.ensureServerCtx(connection).sync.session.data.info[id]?.directory
    const draft = tabs.store.find((tab) => tab.type === "draft" && tab.draftID === query.draftId && tab.server === ServerConnection.key(connection))
    return draft?.type === "draft" ? draft.directory : query.directory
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
    <div ref={container} data-component="web-layout" data-sidebar-collapsed={preferences.collapsed}>
      <Show when={compact() && state.open}>
        <div class="web-navigation-backdrop" onClick={close} aria-hidden="true" />
      </Show>
      <aside
        ref={navigation}
        class="web-navigation"
        style={{ width: !compact() && !preferences.collapsed ? `${navigationWidth()}px` : undefined }}
        data-open={state.open}
        role={compact() ? "dialog" : undefined}
        aria-modal={compact() && state.open ? true : undefined}
        aria-label={language.t("sidebar.nav.projectsAndSessions")}
        inert={compact() && !state.open}
      >
        <nav class="web-rail" aria-label="Stodex">
          <button class="web-brand" type="button" aria-label={language.t("command.session.new")} onClick={newSession}>
            <Mark class="w-5 h-6" />
          </button>
          <IconButtonV2
            data-action="agent-manager"
            icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="9" cy="8" r="3" /><path d="M3 19v-1a6 6 0 0 1 12 0v1M15.5 5.5a3 3 0 0 1 0 5.8M18 14a5 5 0 0 1 3 4.6" />
            </svg>}
            size="large"
            variant="ghost-muted"
            aria-pressed={query.activity === "agents"}
            aria-label={language.t("web.agents.manager.title")}
            title={language.t("web.agents.manager.command")}
            disabled={!command.options.some((option) => option.id === "web.agents.manager" && !option.disabled)}
            onClick={() => {
              close()
              command.trigger("web.agents.manager")
            }}
          />
          <For each={["tasks", "usage"] as const}>
            {(page) => <IconButtonV2
              data-action={`activity-${page}`}
              icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                {page === "tasks" ? <><rect x="3.5" y="4" width="17" height="16" rx="3.5"/><path d="m7.5 9 3 3-3 3m5 .2h4"/></> : <><path d="M4 19.5h16M6.5 15v-4m5.5 4V4.5m5.5 10.5V8"/></>}
              </svg>}
              size="large" variant="ghost-muted" aria-pressed={page === "tasks" ? activity()?.includes("tasks") : !!activity() && !activity()?.includes("tasks")}
              title={language.t(`web.activity.${page}`)} aria-label={language.t(`web.activity.${page}`)}
              disabled={!agentServer()} onClick={() => showActivity(page)}
            />}
          </For>
          <div class="flex-1" />
          <IconButtonV2
            icon={<Icon name="settings-gear" />}
            size="large"
            variant="ghost-muted"
            aria-label={language.t("sidebar.settings")}
            onClick={() => {
              close()
              command.trigger("settings.open")
            }}
          />
        </nav>
        <div class="web-session-sidebar" style={{ display: state.agents ? "none" : undefined }}>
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
            <IconButtonV2
              icon={<Icon name="sidebar-right" />}
              variant="ghost-muted"
              aria-label={language.t("command.sidebar.toggle")}
              title={language.t("command.sidebar.toggle")}
              aria-expanded={compact() ? state.open : !preferences.collapsed}
              onClick={toggle}
            />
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
            projectsHeader={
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
                  <Show
                    when={
                      agentServer() && notification.ensureServerState(ServerConnection.key(agentServer()!)).hasUnseen()
                    }
                  >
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
            }
            connection={historyServer()}
            grouped={state.grouped}
            currentSessionID={currentSessionID()}
            visible={!state.agents && (compact() ? state.open : !preferences.collapsed)}
            onNavigate={() => { close(); if (activity()) showActivity() }}
          />
        </div>
        <Show when={state.agents}>
          <WebAgents
            connection={agentServer()}
            mainHref={state.mainHref}
            visible={compact() ? state.open : !preferences.collapsed}
            onNavigate={close}
          />
        </Show>
        <Show when={!compact() && !preferences.collapsed}>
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
      <div ref={main} class="web-main" inert={compact() && state.open}>
        <div style={{ display: "contents", visibility: activity() ? "hidden" : undefined }} inert={!!activity()} aria-hidden={activity() ? "true" : undefined}>
        <Titlebar
          update={props.update}
          navigation={{
            mount: () => undefined,
            expanded: () => (compact() ? state.open : !preferences.collapsed),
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
          <div id="stodex-web-browser-sidebar" />
        </div>
        </div>
        <Show when={activity() && agentServer()} keyed>
          {(connection) => <div class="web-activity-surface">
            <Suspense fallback={<WebSessionLoading />}>
              <ActivityCenter page={activity()!} connection={connection} sessionID={currentSessionID()}
                directory={activityDirectory()}
                onPage={showActivity} onClose={() => showActivity()} />
            </Suspense>
          </div>}
        </Show>
      </div>
    </div>
  )
}
