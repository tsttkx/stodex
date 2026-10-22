import { createEffect, onCleanup, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useTitlebarRightMount } from "../titlebar"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"
import { useSessionLayout } from "@/pages/session/session-layout"
import { uuid } from "@/utils/uuid"
import { WebSessionCardIcon } from "@/components/web-session-card-icon"

export function WebWorkbenchHeader(props: {
  width: number
  expanded: boolean
  expand: () => void
  close: () => void
  tabsRef: (element: HTMLDivElement) => void
}) {
  const mount = useTitlebarRightMount("stodex-workbench-header")
  createEffect(() => {
    const root = mount()?.closest<HTMLElement>('[data-component="web-layout"]')
    if (!root) return
    root.setAttribute("data-workbench-expanded", String(props.expanded))
    onCleanup(() => root.removeAttribute("data-workbench-expanded"))
  })
  const language = useLanguage()
  const command = useCommand()
  const { tabs, view } = useSessionLayout()
  const browser = () => {
    const tab = `browser:${uuid()}`
    tabs().open(tab)
    view().reviewPanel.open()
    queueMicrotask(() => tabs().setActive(tab))
  }
  return (
    <Show when={mount()}>
      {(target) => (
        <Portal mount={target()}>
          <div class="web-workbench-header" data-expanded={props.expanded} style={{ width: `${props.width}px` }}>
            <div class="web-workbench-tabs" ref={props.tabsRef} />
            <MenuV2 placement="bottom-end">
              <MenuV2.Trigger
                as={IconButtonV2}
                icon={<Icon name="plus" />}
                variant="ghost-muted"
                aria-label={language.t("session.workbench.add")}
              />
              <MenuV2.Portal>
                <MenuV2.Content class="web-workbench-menu">
                  <MenuV2.Item
                    shortcut={command.keybind("terminal.new")}
                    onSelect={() => command.trigger("terminal.new")}
                  >
                    <WebSessionCardIcon kind="terminal" />
                    {language.t("session.workbench.terminal")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={browser}>
                    <WebSessionCardIcon kind="preview" />
                    {language.t("session.workbench.browser")}
                  </MenuV2.Item>
                  <MenuV2.Item shortcut={command.keybind("file.open")} onSelect={() => command.trigger("file.open")}>
                    <Icon name="folder" />
                    {language.t("session.workbench.files")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    onSelect={() => {
                      tabs().open("workflows")
                      view().reviewPanel.open()
                      queueMicrotask(() => tabs().setActive("workflows"))
                    }}
                  >
                    <WebSessionCardIcon kind="workflow" />
                    {language.t("web.workflow.title")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    onSelect={() => {
                      tabs().open("subagents")
                      view().reviewPanel.open()
                      queueMicrotask(() => tabs().setActive("subagents"))
                    }}
                  >
                    <WebSessionCardIcon kind="subagents" />
                    {language.t("web.subagents.title")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
            <TooltipV2
              placement="bottom"
              value={language.t(props.expanded ? "session.workbench.restore" : "session.workbench.expand")}
            >
              <IconButtonV2
                icon={
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.1"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <Show when={props.expanded} fallback={<path d="M10 2h4v4M14 2l-4 4M6 14H2v-4M2 14l4-4" />}>
                      <path d="M14 6h-4V2M10 6l4-4M2 10h4v4M6 10l-4 4" />
                    </Show>
                  </svg>
                }
                variant="ghost-muted"
                aria-label={language.t(props.expanded ? "session.workbench.restore" : "session.workbench.expand")}
                onClick={props.expand}
              />
            </TooltipV2>
            <TooltipV2 placement="bottom" value={language.t("session.workbench.close")}>
              <IconButtonV2
                icon={<Icon name="sidebar-right" />}
                variant="ghost-muted"
                state="pressed"
                aria-label={language.t("session.workbench.close")}
                onClick={props.close}
              />
            </TooltipV2>
          </div>
        </Portal>
      )}
    </Show>
  )
}
