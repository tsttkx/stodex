import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createMemo, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { Icon } from "@stodex-ai/ui/icon"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { DESKTOP_MENU, desktopMenuVisible, type DesktopMenuEntry } from "@/desktop-menu"
import { useSettingsDialog } from "./settings-dialog"
import { useUpdaterAction } from "./updater-action"

const menuLabels = {
  file: "desktop.menu.file",
  edit: "desktop.menu.edit",
  view: "desktop.menu.view",
  help: "desktop.menu.help",
} as const
const labels = {
  "New Session": "command.session.new",
  "Open Project...": "desktop.menu.openFolder",
  Settings: "command.settings.open",
  "Toggle Sidebar": "command.sidebar.toggle",
  "Toggle Terminal": "desktop.menu.terminal",
  "Toggle File Tree": "desktop.menu.fileTree",
  "Export Logs...": "desktop.menu.exportLogs",
  "New Window": "desktop.menu.newWindow",
  "Close Window": "desktop.menu.closeWindow",
  Undo: "desktop.menu.undo",
  Redo: "desktop.menu.redo",
  Cut: "desktop.menu.cut",
  Copy: "desktop.menu.copy",
  Paste: "desktop.menu.paste",
  Delete: "desktop.menu.delete",
  "Select All": "desktop.menu.selectAll",
  Reload: "desktop.menu.reload",
  "Toggle Developer Tools": "desktop.menu.developerTools",
  "Actual Size": "desktop.menu.actualSize",
  "Zoom In": "desktop.menu.zoomIn",
  "Zoom Out": "desktop.menu.zoomOut",
  "Toggle Full Screen": "desktop.menu.fullscreen",
  "Stodex Documentation": "desktop.menu.documentation",
  "Support Forum": "desktop.menu.support",
  "Share Feedback": "desktop.menu.feedback",
  "Report a Bug": "desktop.menu.reportBug",
  "Check for Updates...": "desktop.menu.checkUpdates",
  "About Stodex": "desktop.menu.about",
  "Exit Stodex": "desktop.menu.quit",
} as const

export function DesktopUpdate() {
  const platform = usePlatform()
  const language = useLanguage()
  const updater = useUpdaterAction()
  const state = () => platform.updater?.state()
  const percent = () => {
    const current = state()
    if (current?.status === "downloading" || current?.status === "verifying") return current.percent
  }
  const label = () => {
    const current = state()
    if (current?.status === "verifying") return language.t("settings.updates.verifying")
    if (current?.status === "downloading" && current.percent === undefined) return language.t("settings.updates.preparing")
    if (current?.status === "ready") {
      if (platform.os === "windows" && updater.automatic()) return language.t("settings.updates.ready", { version: current.version })
      return language.t("toast.update.description", { version: current.version })
    }
    return language.t("settings.updates.progress")
  }
  return (
    <Show when={state()?.status === "downloading" || state()?.status === "verifying" || state()?.status === "ready"}>
      <div class="desktop-update" data-status={state()?.status} title={updater.description()}>
        <span class="desktop-update-label" role="status">{label()}</span>
        <Show keyed when={state()?.status !== "ready" && state()?.status}>
          <div data-component="update-progress" role="progressbar" aria-label={updater.description()}
            aria-valuenow={percent()} aria-valuemin={0} aria-valuemax={100}>
            <span class="desktop-update-track">
              <span style={{ width: percent() === undefined ? undefined : `${percent()}%` }} />
            </span>
            <span>{percent() === undefined ? "…" : `${percent()}%`}</span>
          </div>
        </Show>
        <Show when={state()?.status === "downloading" && (percent() ?? 0) < 100}>
          <button type="button" data-action="update-cancel" onClick={updater.cancel}
            title={language.t("settings.updates.action.stop")} aria-label={language.t("settings.updates.action.stop")}>
            <span aria-hidden="true" />
            {language.t("settings.updates.action.stop")}
          </button>
        </Show>
      </div>
    </Show>
  )
}

export function DesktopToolbar(props: {
  canBack: boolean
  canForward: boolean
  back: () => void
  forward: () => void
  sidebar?: { expanded: () => boolean; toggle: () => void }
}) {
  const command = useCommand()
  const language = useLanguage()
  const platform = usePlatform()
  const os = platform.platform === "desktop" && platform.os === "macos" ? "macos" : "windows"
  const shortcuts = useSettingsDialog("shortcuts")
  const [state, setState] = createStore({
    open: undefined as string | undefined, compact: false, compactMenu: undefined as keyof typeof menuLabels | undefined,
  })
  let lastFocused: HTMLElement | undefined
  let restoreEditor = false
  let escaped: HTMLButtonElement | undefined
  const triggers = new Map<string, HTMLButtonElement>()
  const entries = (id: string) =>
    DESKTOP_MENU.find((menu) => menu.id === id)?.items?.filter((entry) => desktopMenuVisible(entry, os)) ?? []
  const menus = createMemo(() => [
    {
      id: "file" as const,
      items: [
        ...entries("file").filter((entry) => entry.type === "item" && entry.action === "window.new"),
        ...entries("file").filter((entry) => entry.type === "item" && entry.command === "session.new"),
        { type: "item", command: "web.project.create" },
        { type: "separator" },
        ...entries("file").filter((entry) => entry.type === "item" && entry.command === "project.open"),
        { type: "separator" },
        ...entries("file").filter((entry) => entry.type === "item" && entry.action === "window.close"),
        { type: "separator" },
        { type: "item", label: "Exit Stodex", action: "app.quit" },
      ] as DesktopMenuEntry[],
    },
    {
      id: "edit" as const,
      items: [
        ...entries("edit"),
        { type: "separator" },
        { type: "item", command: "settings.open" },
      ] as DesktopMenuEntry[],
    },
    {
      id: "view" as const,
      items: [
        ...entries("view").filter((entry) => entry.type === "separator" || entry.action !== "view.toggleDevTools"),
        { type: "separator" },
        { type: "item", command: "web.tab.new" },
        { type: "separator" },
        ...entries("go"),
      ] as DesktopMenuEntry[],
    },
    {
      id: "help" as const,
      items: [
        ...entries("help"),
        { type: "separator" },
        { type: "item", command: "desktop.shortcuts" },
        { type: "item", label: "Toggle Developer Tools", action: "view.toggleDevTools" },
        { type: "separator" },
        { type: "item", label: "Check for Updates...", action: "app.checkForUpdates" },
        { type: "item", label: "About Stodex", action: "app.about" },
      ] as DesktopMenuEntry[],
    },
  ])
  command.register("desktop-toolbar", () => [
    {
      id: "desktop.shortcuts",
      title: language.t("settings.shortcuts.title"),
      hidden: true,
      onSelect: shortcuts,
    },
  ])
  const commandID = (id: string) => (id === "session.new" ? "tab.new" : id)
  const option = (id: string) => command.options.find((option) => option.id === commandID(id))
  const label = (entry: Exclude<DesktopMenuEntry, { type: "separator" }>) => {
    if (entry.label && Object.hasOwn(labels, entry.label)) return language.t(labels[entry.label as keyof typeof labels])
    return (entry.command && option(entry.command)?.title) || entry.label || ""
  }
  const run = (entry: Exclude<DesktopMenuEntry, { type: "separator" }>) => {
    if (entry.command) return command.trigger(commandID(entry.command))
    if (entry.action) {
      // Native editing must target the editor that owned focus before the menu.
      if (entry.action.startsWith("edit.")) {
        restoreEditor = true
        const action = entry.action
        requestAnimationFrame(() => {
          if (lastFocused?.isConnected) lastFocused.focus({ preventScroll: true })
          void platform.runDesktopMenuAction?.(action)
        })
        return
      }
      void platform.runDesktopMenuAction?.(entry.action)
      return
    }
    if (entry.href) platform.openLink(entry.href)
  }
  const rememberFocus = () => {
    restoreEditor = false
    const active = document.activeElement
    if (active instanceof HTMLElement && !active.closest(".desktop-toolbar, .desktop-toolbar-menu"))
      lastFocused = active
  }
  const switchMenu = (event: KeyboardEvent, id: string) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    const items = menus()
    const index = items.findIndex((menu) => menu.id === id)
    const next = items[(index + (event.key === "ArrowRight" ? 1 : items.length - 1)) % items.length].id
    const open = state.open !== undefined
    setState("open", undefined)
    triggers.get(next)?.focus()
    if (open) setState("open", next)
  }
  const escapeMenu = () => {
    if (state.open) escaped = triggers.get(state.open)
  }
  const closeFocus = (event: Event, id: string) => {
    const trigger = triggers.get(id)
    const active = document.activeElement
    const outside = active instanceof HTMLElement && active !== document.body && !active.closest(".desktop-toolbar, .desktop-toolbar-menu")
      ? active
      : undefined
    const target = outside ?? escaped
    const switching = state.open && state.open !== id
    if (target || restoreEditor || switching) event.preventDefault()
    // The dropdown still focuses its own trigger synchronously after this
    // callback, even if cancelled. That focus can dismiss the newly opened menu.
    if (trigger && !trigger.inert && (switching || restoreEditor || (target && target !== trigger))) {
      trigger.inert = true
      queueMicrotask(() => { trigger.inert = false })
    }
    if (!target) return
    // A closing menu may still own focus until its DOM is removed.
    queueMicrotask(() => {
      if (!target.isConnected || state.open || (!outside && target !== escaped)) return
      const current = document.activeElement
      if (current === trigger || current === document.body || current?.closest(".desktop-toolbar-menu[data-closed]") ||
        (target === escaped && current?.closest("[data-desktop-menu], .desktop-toolbar-overflow")))
        target.focus({ preventScroll: true })
    })
  }
  let menusRegion!: HTMLDivElement
  let menusList!: HTMLDivElement
  onMount(() => {
    const clearEscape = () => { escaped = undefined }
    document.addEventListener("pointerdown", clearEscape, true)
    document.addEventListener("keydown", clearEscape, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", clearEscape, true)
      document.removeEventListener("keydown", clearEscape, true)
    })
    const update = () => {
      const compact = menusList.getBoundingClientRect().width > menusRegion.getBoundingClientRect().width + 0.5
      if (compact !== state.compact) setState({ compact, open: undefined })
    }
    const observer = new ResizeObserver(update)
    observer.observe(menusRegion)
    observer.observe(menusList)
    update()
    onCleanup(() => observer.disconnect())
  })
  const menuItems = (rows: DesktopMenuEntry[]) => (
    <For each={rows
      .filter((row) => row.type === "separator" || label(row).trim())
      .filter((row, index, list) => row.type !== "separator" ||
        (index > 0 && list[index - 1].type !== "separator" && list.slice(index + 1).some((next) => next.type !== "separator")))}>
      {(entry) =>
        entry.type === "separator" ? (
          <DropdownMenu.Separator />
        ) : (
          <DropdownMenu.Item
            data-desktop-entry={entry.command ?? entry.action}
            disabled={!!entry.command && (!option(entry.command) || !!option(entry.command)?.disabled)}
            onSelect={() => run(entry)}
          >
            <DropdownMenu.ItemLabel>{label(entry)}</DropdownMenu.ItemLabel>
            <Show
              when={
                entry.command
                  ? command.keybind(commandID(entry.command))
                  : (entry.accelerator?.[os] ?? entry.accelerator?.windows?.replace("Ctrl", "Cmd"))
              }
            >
              {(keybind) => <span class="desktop-toolbar-keybind">{keybind()}</span>}
            </Show>
          </DropdownMenu.Item>
        )
      }
    </For>
  )
  const button = (label: string, disabled: boolean, onClick: () => void, icon: JSX.Element, expanded?: () => boolean) => (
    <button
      type="button"
      class="desktop-toolbar-icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-expanded={expanded?.()}
      onClick={onClick}
    >
      {icon}
    </button>
  )
  return (
    <nav class="desktop-toolbar" aria-label={language.t("desktop.menu.toolbar")}>
      <Show when={props.sidebar}>
        {(sidebar) =>
          button(
            language.t("command.sidebar.toggle"),
            false,
            sidebar().toggle,
            <svg data-desktop-sidebar-icon viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
              <rect x="1.75" y="2.5" width="12.5" height="11" rx="3.2" />
              <path d="M6 2.8v10.4" />
            </svg>,
            sidebar().expanded,
          )
        }
      </Show>
      {button(language.t("common.goBack"), !props.canBack, props.back, <InterfaceIcon name="chevron-left" />)}
      {button(language.t("common.goForward"), !props.canForward, props.forward, <InterfaceIcon name="chevron-right" />)}
      <div class="desktop-toolbar-menus" ref={menusRegion}>
        <div ref={menusList} class="desktop-toolbar-menu-list" role="menubar" inert={state.compact}
          aria-label={language.t("desktop.menu.application")}>
        <For each={menus()}>
          {(menu) => (
            <DropdownMenu
              modal={false}
              placement="bottom-start"
              gutter={6}
              open={state.open === menu.id}
              onOpenChange={(open) =>
                setState("open", open ? menu.id : state.open === menu.id ? undefined : state.open)
              }
            >
              <DropdownMenu.Trigger
                ref={(element: HTMLButtonElement) => triggers.set(menu.id, element)}
                class="desktop-toolbar-menu-trigger"
                data-desktop-menu={menu.id}
                role="menuitem"
                onPointerDown={rememberFocus}
                onKeyDown={(event) => {
                  rememberFocus()
                  switchMenu(event, menu.id)
                }}
                onPointerEnter={() => {
                  if (state.open) setState("open", menu.id)
                }}
              >
                {language.t(menuLabels[menu.id])}
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  class="desktop-toolbar-menu"
                  data-desktop-popup={menu.id}
                  onKeyDown={(event) => switchMenu(event, menu.id)}
                  onEscapeKeyDown={escapeMenu}
                  onCloseAutoFocus={event => closeFocus(event, menu.id)}
                >
                  {menuItems(menu.items)}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu>
          )}
        </For>
        </div>
        <Show when={state.compact}>
          <DropdownMenu modal={false} placement="bottom-start" gutter={6}
            open={state.open === "compact"} onOpenChange={open => {
              if (open !== (state.open === "compact")) setState({ open: open ? "compact" : undefined, compactMenu: undefined })
            }}>
            <DropdownMenu.Trigger ref={(element: HTMLButtonElement) => triggers.set("compact", element)}
              class="desktop-toolbar-icon desktop-toolbar-overflow"
              aria-label={language.t("desktop.menu.application")} onPointerDown={rememberFocus} onKeyDown={rememberFocus}>
              <Icon name="menu" size="small" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="desktop-toolbar-menu" data-desktop-popup={state.compactMenu}
                onKeyDown={event => {
                  if (event.key !== "ArrowLeft" || !state.compactMenu) return
                  event.preventDefault()
                  const previous = state.compactMenu
                  setState("compactMenu", undefined)
                  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-desktop-group="${previous}"]`)?.focus())
                }}
                onEscapeKeyDown={escapeMenu}
                onCloseAutoFocus={event => closeFocus(event, "compact")}>
                <Show when={menus().find(menu => menu.id === state.compactMenu)} fallback={
                  <For each={menus()}>{menu => {
                    let hoverTimer: ReturnType<typeof setTimeout> | undefined
                    const clearHover = () => {
                      clearTimeout(hoverTimer)
                      hoverTimer = undefined
                    }
                    onCleanup(clearHover)
                    const select = (element: HTMLElement, focus: boolean) => {
                      const popup = element.closest<HTMLElement>('[role="menu"]')
                      popup?.focus({ preventScroll: true })
                      setState("compactMenu", menu.id)
                      if (focus) requestAnimationFrame(() =>
                        popup?.querySelector<HTMLElement>('[data-desktop-entry]:not([data-disabled])')?.focus())
                    }
                    let item!: HTMLDivElement
                    return <DropdownMenu.Item closeOnSelect={false} data-desktop-group={menu.id} aria-haspopup="menu"
                      ref={item}
                      onPointerMove={event => {
                        if (event.pointerType === "mouse" && hoverTimer === undefined)
                          hoverTimer = setTimeout(() => select(item, false), 180)
                      }}
                      onPointerLeave={clearHover}
                      onKeyDown={event => { if (event.key === "ArrowRight") { event.preventDefault(); select(item, true) } }}
                      onSelect={() => select(item, true)}>
                      <span data-slot="dropdown-menu-item-label">{language.t(menuLabels[menu.id])}</span>
                      <Icon name="chevron-right" size="small" />
                    </DropdownMenu.Item>
                  }}</For>
                }>{menu => <>
                  <DropdownMenu.Item closeOnSelect={false} onSelect={() => setState("compactMenu", undefined)}>
                    <Icon name="chevron-left" size="small" /><span>{language.t(menuLabels[menu().id])}</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator />
                  {menuItems(menu().items)}
                </>}</Show>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </Show>
      </div>
    </nav>
  )
}
