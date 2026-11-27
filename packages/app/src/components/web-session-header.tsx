import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createEffect, createMemo, For, Show, type JSX, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useParams, useSearchParams } from "@solidjs/router"
import { createMediaQuery } from "@solid-primitives/media"
import { HoverCard } from "@kobalte/core/hover-card"
import { useQueryClient } from "@tanstack/solid-query"
import { usePlatform } from "@/context/platform"
import { createSessionHeaderOverlay, dismissSessionHeaderOverlay } from "./web-session-header-overlay"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useGlobal } from "@/context/global"
import { useTabs } from "@/context/tabs"
import { decodeFilePath } from "@/context/file/path"
import { ServerConnection } from "@/context/server"
import { archiveHomeSession } from "@/pages/home-session-archive"
import { formatServerError } from "@/utils/server-errors"
import { showToast } from "@/utils/toast"
import { useTitlebarRightMount } from "./titlebar"
import { RenameSession } from "./web-session-actions"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { useSessionLayout } from "@/pages/session/session-layout"
import { browserLocation } from "./session/web-browser-tab"
import { WebBrowserSidebar } from "./session/web-workbench-content"
import "./web-subagents.css"
import "./web-session-header.css"

export function WebSessionHeader(props: ParentProps) {
  const params = useParams()
  const [query] = useSearchParams<{ activity?: string }>()
  const language = useLanguage()
  const command = useCommand()
  const sdk = useSDK()
  const server = useServerSDK()
  const global = useGlobal()
  const tabs = useTabs()
  const dialog = useDialog()
  const queries = useQueryClient()
  const mount = useTitlebarRightMount()
  const browserMount = useTitlebarRightMount("stodex-web-browser-sidebar")
  const platform = usePlatform()
  const wide = createMediaQuery("(min-width: 768px)")
  const desktop = () => platform.platform === "desktop" || wide()
  const panel = useSessionLayout()
  const browserTabs = createMemo(() =>
    panel
      .tabs()
      .all()
      .filter((tab) => tab.startsWith("browser:")),
  )
  const browserOpen = () => browserTabs().length > 0 && panel.view().reviewPanel.opened()
  const openTabs = createMemo(() => {
    if (!params.id || !desktop()) return []
    const tabs = panel.tabs().all()
    if (!tabs.length && !panel.tabs().active()) return []
    return panel.tabs().showReviewTab() ? ["review", ...tabs] : tabs
  })
  const tabName = (tab: string) => {
    if (tab === "review") return language.t("web.sessionCard.changes")
    if (tab === "open-file" || tab === "files") return language.t("session.workbench.files")
    if (tab === "workflows") return language.t("web.workflow.title")
    if (tab === "sources") return language.t("web.sessionCard.sources")
    if (tab === "subagents") return language.t("web.subagents.title")
    if (tab.startsWith("browser:")) return browserLocation(tab)?.title || language.t("web.header.newTab")
    if (tab.startsWith("terminal:")) return language.t("terminal.title")
    if (tab === "context") return language.t("session.tab.context")
    const path = tab.startsWith("file://") ? decodeFilePath(tab) : tab
    return path.split(/[\\/]/).at(-1) || path
  }
  const context = () => global.ensureServerCtx(server().server)
  const session = () => (params.id ? context().sync.session.get(params.id) : undefined)
  const [state, setState] = createStore({ menu: false, preview: false, busy: false })
  let header: HTMLDivElement | undefined
  const menuChange = createSessionHeaderOverlay(
    () => header,
    (open) => setState("menu", open),
  )
  const previewChange = createSessionHeaderOverlay(
    () => header,
    (open) => setState("preview", open),
  )
  const openWorkbench = (tab?: string) => {
    dismissSessionHeaderOverlay(header)
    if (tab) panel.tabs().setActive(tab)
    if (!panel.tabs().active()) panel.tabs().setActive(openTabs()[0])
    panel.view().reviewPanel.open()
  }
  createEffect(() => {
    if (!desktop() || panel.view().reviewPanel.opened() || !openTabs().length) previewChange(false)
  })
  createEffect(() => {
    params.id
    server().scope
    setState({ menu: false, preview: false })
  })
  const failure = (error: unknown) =>
    showToast({ title: language.t("common.requestFailed"), description: formatServerError(error, language.t) })
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ["web-session-history"] })
    void queries.invalidateQueries({ queryKey: ["web-session-search"] })
  }
  const rename = () => {
    const target = session()
    const owner = context()
    if (target) dialog.show(() => <RenameSession session={target} context={owner} onSave={refresh} />)
  }
  const archive = async () => {
    const target = session()
    if (!target || state.busy) return
    const owner = context()
    const key = ServerConnection.key(server().server)
    setState("busy", true)
    if (target.time.archived) {
      await owner.sdk.client.session
        .update({ sessionID: target.id, directory: target.directory, time: { archived: 0 } }, { throwOnError: true })
        .then((result) => {
          if (result.data) owner.sync.session.remember(result.data)
          refresh()
        })
        .catch(failure)
        .finally(() => setState("busy", false))
      return
    }
    await archiveHomeSession({
      server: key,
      session: target,
      update: async (input) => {
        const result = await owner.sdk.client.session.update(input, { throwOnError: true })
        if (result.data) owner.sync.session.remember(result.data)
      },
      remove: () => {
        refresh()
        if (params.id === target.id && ServerConnection.key(server().server) === key)
          tabs.newDraft({ server: key, directory: target.directory })
      },
      onError: failure,
    }).finally(() => setState("busy", false))
  }
  const copy = (value: string) => void navigator.clipboard.writeText(value).catch(failure)
  const canShare = () => !!session() && command.options.some(item => item.id === "session.share" && !item.disabled)
  command.register("web-session-header", () => [
    {
      id: "web.tab.new",
      title: language.t("web.header.newTab"),
      keybind: "mod+shift+b",
      disabled: !panel.browserEnabled(),
      onSelect: panel.openBrowserTab,
    },
    {
      id: "web.session.rename",
      title: language.t("common.rename"),
      keybind: "mod+alt+r",
      disabled: !session(),
      onSelect: rename,
    },
    {
      id: "web.session.archive",
      title: language.t(session()?.time.archived ? "web.header.restoreChat" : "common.archive"),
      keybind: "mod+shift+a",
      disabled: !session(),
      onSelect: () => void archive(),
    },
  ])
  return (
    <Show when={query.activity !== "agents" && mount()}>
      {(target) => (
        <Portal mount={target()}>
          <div ref={header} class="web-session-header" data-component="web-session-header">
            <MenuV2 placement="bottom-end" gutter={8} open={state.menu} onOpenChange={menuChange}>
              <MenuV2.Trigger class="web-header-button" aria-label={language.t("common.moreOptions")}>
                <InterfaceIcon name="ellipsis" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-session-menu">
                  <MenuV2.Item disabled={!session()} shortcut={command.keybind("web.session.rename")} onSelect={rename}>
                    <WebSessionCardIcon kind="edit" />
                    {language.t("common.rename")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    disabled={!session()}
                    shortcut={command.keybind("web.session.pin")}
                    onSelect={() => command.trigger("web.session.pin")}
                  >
                    <HeaderIcon kind="pin" />
                    {command.options.find((item) => item.id === "web.session.pin")?.title ??
                      language.t("web.sidebar.pin")}
                  </MenuV2.Item>
                  <MenuV2.Separator />
                  <MenuV2.Item disabled>
                    <HeaderIcon kind="side" />
                    {language.t("web.header.sideChat")}
                  </MenuV2.Item>
                  <HeaderSubmenu
                    disabled={!session()}
                    label={
                      <>
                        <Icon name="branch" />
                        {language.t("web.header.branch")}
                      </>
                    }
                  >
                    <MenuV2.Item onSelect={() => command.trigger("session.fork")}>
                      {language.t("command.session.fork")}
                    </MenuV2.Item>
                  </HeaderSubmenu>
                  <MenuV2.Item disabled>
                    <HeaderIcon kind="clock" />
                    {language.t("web.header.schedule")}
                  </MenuV2.Item>
                  <MenuV2.Separator />
                  <MenuV2.Item
                    disabled={!canShare()}
                    onSelect={() => command.trigger("session.share")}
                  >
                    <HeaderIcon kind="share" />
                    {language.t("session.share.action.share")}
                  </MenuV2.Item>
                  <HeaderSubmenu
                    label={
                      <>
                        <Icon name="outline-copy" />
                        {language.t("web.header.copy")}
                      </>
                    }
                  >
                    <MenuV2.Item onSelect={() => copy(window.location.href)}>
                      {language.t("web.header.copyLink")}
                    </MenuV2.Item>
                    <MenuV2.Item disabled={!session()} onSelect={() => copy(session()?.title ?? "")}>
                      {language.t("web.header.copyTitle")}
                    </MenuV2.Item>
                    <MenuV2.Item onSelect={() => copy(sdk().directory)}>
                      {language.t("web.sessionCard.copyDirectory")}
                    </MenuV2.Item>
                  </HeaderSubmenu>
                  <MenuV2.Separator />
                  <MenuV2.Item
                    onSelect={() => window.open(window.location.href, "_blank", "popup,noopener,noreferrer")}
                  >
                    <HeaderIcon kind="window" />
                    {language.t("web.header.newWindow")}
                  </MenuV2.Item>
                  <HeaderSubmenu
                    label={
                      <>
                        <HeaderIcon kind="external" />
                        {language.t("web.fileCard.openWith")}
                      </>
                    }
                  >
                    <MenuV2.Item onSelect={() => window.open(window.location.href, "_blank", "noopener,noreferrer")}>
                      {language.t("web.header.browser")}
                    </MenuV2.Item>
                  </HeaderSubmenu>
                  <MenuV2.Separator />
                  <MenuV2.Item
                    disabled={!session() || state.busy}
                    shortcut={command.keybind("web.session.archive")}
                    onSelect={() => void archive()}
                  >
                    <Icon name="archive" />
                    {language.t(session()?.time.archived ? "web.header.restoreChat" : "common.archive")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
            <Show when={params.id}>
              <button type="button" class="web-header-button" data-action="share-session"
                aria-label={language.t("session.share.action.share")} title={language.t("session.share.action.share")}
                disabled={!canShare()} onClick={() => command.trigger("session.share")}>
                <InterfaceIcon name="upload" />
              </button>
            </Show>
            {props.children}
            <Show when={(!params.id || !desktop() || !panel.view().reviewPanel.opened()) && !browserOpen()}>
              <Show
                when={openTabs().length}
                fallback={
                  <Tooltip
                    value={`${language.t("web.header.newTab")} ${command.keybind("web.tab.new")}`}
                    placement="bottom"
                  >
                    <button
                      class="web-header-button"
                      aria-label={language.t("web.header.newTab")}
                      disabled={!panel.browserEnabled()}
                      onClick={panel.openBrowserTab}
                    >
                      <RightPanelIcon />
                    </button>
                  </Tooltip>
                }
              >
                <HoverCard
                  placement="bottom-end"
                  gutter={6}
                  openDelay={180}
                  closeDelay={120}
                  open={state.preview}
                  onOpenChange={previewChange}
                >
                  <HoverCard.Trigger
                    as="button"
                    type="button"
                    role="button"
                    class="web-header-button"
                    aria-label={language.t("web.header.openTabs")}
                    data-action="open-workbench-tabs"
                    onClick={() => openWorkbench()}
                  >
                    <RightPanelIcon />
                  </HoverCard.Trigger>
                  <HoverCard.Portal>
                    <HoverCard.Content
                      class="web-open-tabs-menu"
                      role="region"
                      aria-label={language.t("web.header.openTabs")}
                    >
                      <div class="web-open-tabs-caption">{language.t("web.header.openTabs")}</div>
                      <For each={openTabs()}>
                        {(tab) => (
                          <button type="button" class="web-open-tab" onClick={() => openWorkbench(tab)}>
                            <WebSessionCardIcon
                              kind={
                                tab === "sources"
                                  ? "sources"
                                  : tab === "review"
                                    ? "changes"
                                    : tab.startsWith("browser:")
                                      ? "preview"
                                      : tab.startsWith("terminal:")
                                        ? "terminal"
                                        : tab === "subagents"
                                          ? "subagents"
                                          : tab === "workflows"
                                            ? "workflow"
                                            : "read"
                              }
                            />
                            <span class="web-open-tab-name" title={tabName(tab)}>
                              {tabName(tab)}
                            </span>
                          </button>
                        )}
                      </For>
                    </HoverCard.Content>
                  </HoverCard.Portal>
                </HoverCard>
              </Show>
            </Show>
          </div>
          <Show when={browserOpen() && (!params.id || !desktop()) && browserMount()}>
            {(slot) => (
              <Portal mount={slot()}>
                <WebBrowserSidebar tabs={browserTabs()} />
              </Portal>
            )}
          </Show>
        </Portal>
      )}
    </Show>
  )
}

function HeaderSubmenu(props: { label: JSX.Element; disabled?: boolean; children: JSX.Element }) {
  const [state, setState] = createStore({ open: false })
  let content: HTMLDivElement | undefined
  let entering = false
  return (
    <MenuV2.Sub
      open={state.open}
      onOpenChange={(open) => {
        if (!open && entering) return
        setState("open", open)
      }}
    >
      <MenuV2.SubTrigger
        disabled={props.disabled}
        onPointerLeave={(event) => {
          // Kobalte can focus the parent menu and close a left-flipped submenu
          // during a fast pointer crossing, before the destination receives its click.
          entering = event.relatedTarget instanceof Node && !!content?.contains(event.relatedTarget)
          queueMicrotask(() => {
            entering = false
          })
        }}
      >
        {props.label}
      </MenuV2.SubTrigger>
      <MenuV2.Portal>
        <MenuV2.SubContent ref={content} class="web-session-menu">
          {props.children}
        </MenuV2.SubContent>
      </MenuV2.Portal>
    </MenuV2.Sub>
  )
}

const headerGlyphs = {
  pin: "pin", clock: "history", share: "upload",
  side: "circle-plus", window: "app-window", external: "arrow-up-right",
} as const

function HeaderIcon(props: { kind: keyof typeof headerGlyphs }) {
  return <InterfaceIcon name={headerGlyphs[props.kind]} />
}

function RightPanelIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"
      data-header-icon="right-panel" aria-hidden="true">
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="3.2" />
      <path d="M10 2.8v10.4" />
    </svg>
  )
}
