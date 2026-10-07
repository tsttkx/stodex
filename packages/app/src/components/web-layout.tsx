import { createEffect, createMemo, onCleanup, Show, Suspense, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { useLocation, useNavigate } from "@solidjs/router"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { Mark } from "@stodex-ai/ui/logo"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useTabs } from "@/context/tabs"
import { useGlobal } from "@/context/global"
import { ServerConnection, useServer } from "@/context/server"
import { legacySessionServer, parseServerKey, sessionHref } from "@/utils/session-route"
import { webAgentMain } from "@/utils/web-agent-main"
import { Titlebar, type TitlebarUpdate } from "./titlebar"
import { WebAgents } from "./web-agents"
import "./web-layout.css"
import "./web-messages.css"

export function WebLayout(props: ParentProps<{ update: TitlebarUpdate }>) {
  const language = useLanguage()
  const command = useCommand()
  const dialog = useDialog()
  const tabs = useTabs()
  const global = useGlobal()
  const server = useServer()
  const navigate = useNavigate()
  const location = useLocation()
  // Leave room for both the conversation and workbench before reserving a fixed sidebar.
  const compact = createMediaQuery("(max-width: 1279px)")
  const [state, setState] = createStore({
    open: false,
    collapsed: false,
    mount: undefined as HTMLElement | undefined,
    agents: false,
    mainHref: undefined as string | undefined,
  })
  let navigation!: HTMLElement
  const close = () => setState("open", false)
  const home = () => {
    setState("agents", false)
    setState("mainHref", undefined)
    navigate("/")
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

  command.register("web.agents.open", () => [
    {
      id: "web.agents.open",
      title: language.t("web.agents.title"),
      hidden: true,
      onSelect: () => {
        setState({ agents: true, collapsed: false })
        if (compact()) setState("open", true)
      },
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
    <div data-component="web-layout" data-sidebar-collapsed={state.collapsed}>
      <Show when={compact() && state.open}>
        <div class="web-navigation-backdrop" onClick={close} aria-hidden="true" />
      </Show>
      <aside
        ref={navigation}
        class="web-navigation"
        data-open={state.open}
        role={compact() ? "dialog" : undefined}
        aria-modal={compact() && state.open ? true : undefined}
        aria-label={language.t("sidebar.nav.projectsAndSessions")}
        inert={compact() && !state.open}
      >
        <nav class="web-rail" aria-label="Stodex">
          <button class="web-brand" type="button" aria-label={language.t("home.title")} onClick={home}>
            <Mark class="w-5 h-6" />
          </button>
          <IconButtonV2
            icon={
              <svg
                viewBox="0 0 24 24"
                width="20"
                height="20"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M12 8V4H8" />
                <rect width="16" height="12" x="4" y="8" rx="2" />
                <path d="M2 14h2m16 0h2m-13-1v2m6-2v2" />
              </svg>
            }
            size="large"
            variant="ghost-muted"
            aria-label={language.t("web.agents.title")}
            aria-pressed={state.agents}
            onClick={() => {
              setState("agents", !state.agents)
              setState("collapsed", false)
              if (compact()) setState("open", true)
            }}
          />
          <IconButtonV2
            icon={<Icon name="grid-plus" />}
            size="large"
            variant="ghost-muted"
            aria-label={language.t("home.title")}
            aria-current={location.pathname === "/" ? "page" : undefined}
            onClick={home}
          />
          <IconButtonV2
            icon={<Icon name="edit" />}
            size="large"
            variant="ghost-muted"
            aria-label={language.t("command.session.new")}
            onClick={() => {
              setState("agents", false)
              setState("mainHref", undefined)
              command.trigger("tab.new")
              close()
            }}
          />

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
              aria-label={language.t("home.title")}
              onClick={home}
            />
            <IconButtonV2
              icon={<Icon name="plus" />}
              variant="ghost-muted"
              aria-label={language.t("command.session.new")}
              onClick={() => {
                command.trigger("tab.new")
                close()
              }}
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
          <div class="web-session-list" ref={(element) => setState("mount", element)} />
          <Show when={tabs.ready() && tabs.store.length === 0}>
            <button type="button" class="web-session-empty" onClick={home}>
              {language.t("home.title")}
            </button>
          </Show>
        </div>
        <Show when={state.agents}>
          <WebAgents
            connection={agentServer()}
            mainHref={state.mainHref}
            visible={compact() ? state.open : !state.collapsed}
            onNavigate={close}
          />
        </Show>
      </aside>
      <div class="web-main" inert={compact() && state.open}>
        <Titlebar
          update={props.update}
          navigation={{
            mount: () => state.mount,
            expanded: () => (compact() ? state.open : !state.collapsed),
            toggle: () => (compact() ? setState("open", !state.open) : setState("collapsed", !state.collapsed)),
            onNavigate: close,
          }}
        />
        <main class="flex-1 min-h-0 min-w-0 overflow-x-hidden flex flex-col items-start contain-strict">
          <Suspense>{props.children}</Suspense>
        </main>
      </div>
    </div>
  )
}
