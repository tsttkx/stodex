import { createMemo, For, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { Icon } from "@stodex-ai/ui/icon"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { DESKTOP_MENU, desktopMenuVisible, type DesktopMenuEntry } from "@/desktop-menu"
import { useSettingsDialog } from "./settings-dialog"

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
  const [state, setState] = createStore({ open: undefined as string | undefined })
  let lastFocused: HTMLElement | undefined
  let restoreEditor = false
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
  const button = (label: string, disabled: boolean, onClick: () => void, icon: JSX.Element, expanded?: boolean) => (
    <button
      type="button"
      class="desktop-toolbar-icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-expanded={expanded}
      onClick={onClick}
    >
      {icon}
    </button>
  )
  return (
    <nav class="desktop-toolbar" aria-label={language.t("desktop.menu.toolbar")}>
      {button(language.t("common.goBack"), !props.canBack, props.back, <Icon name="arrow-left" size="small" />)}
      {button(
        language.t("common.goForward"),
        !props.canForward,
        props.forward,
        <Icon name="arrow-right" size="small" />,
      )}
      <Show when={props.sidebar}>
        {(sidebar) =>
          button(
            language.t("command.sidebar.toggle"),
            false,
            sidebar().toggle,
            <svg data-desktop-sidebar-icon width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2.5" stroke="currentColor" stroke-width="1.15" />
              <path d="M6 2.8v10.4" stroke="currentColor" stroke-width="1.15" />
            </svg>,
            sidebar().expanded(),
          )
        }
      </Show>
      <div class="desktop-toolbar-menus" role="menubar" aria-label={language.t("desktop.menu.application")}>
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
                  onCloseAutoFocus={(event) => {
                    if (restoreEditor || (state.open && state.open !== menu.id)) event.preventDefault()
                  }}
                >
                  <For each={menu.items}>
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
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu>
          )}
        </For>
      </div>
    </nav>
  )
}
