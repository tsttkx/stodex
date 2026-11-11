import { For, Show } from "solid-js"
import { WebBrowserTab, BrowserTabIcon, browserLocation } from "./web-browser-tab"
import { Portal } from "solid-js/web"
import { Tabs } from "@stodex-ai/ui/tabs"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { useLanguage } from "@/context/language"
import { useSessionLayout } from "@/pages/session/session-layout"
import { useTitlebarRightMount } from "../titlebar"

// Drafts and narrow layouts have no full session workbench.
export function WebBrowserSidebar(props: { tabs: string[] }) {
  const language = useLanguage()
  const panel = useSessionLayout()
  const header = useTitlebarRightMount("stodex-workbench-header")
  const active = () => props.tabs.find((tab) => tab === panel.tabs().active()) ?? props.tabs[0]
  return (
    <aside class="web-browser-sidebar" aria-label={language.t("session.workbench.browser")}>
      <div class="h-full flex flex-col">
        <Show when={header()}>
          {(target) => (
            <Portal mount={target()}>
              <div class="web-workbench-header web-draft-workbench-header">
                <div class="web-workbench-tabs">
                  <Tabs value={active()} onChange={(tab) => panel.tabs().setActive(tab)}>
                    <Tabs.List class="min-w-0 overflow-x-auto">
                      <For each={props.tabs}>
                        {(tab) => (
                          <Tabs.Trigger
                            value={tab}
                            onMiddleClick={() => panel.tabs().close(tab)}
                            closeButton={
                              <IconButton
                                icon="close-small"
                                variant="ghost"
                                aria-label={language.t("common.closeTab")}
                                onClick={() => panel.tabs().close(tab)}
                              />
                            }
                          >
                            <BrowserTabIcon tab={tab} />
                            <span class="sidebar-browser-tab-title">
                              {browserLocation(tab)?.title || language.t("session.workbench.browser")}
                            </span>
                          </Tabs.Trigger>
                        )}
                      </For>
                    </Tabs.List>
                  </Tabs>
                </div>
                <IconButton
                  icon="plus-small"
                  variant="ghost"
                  aria-label={language.t("web.header.newTab")}
                  onClick={panel.openBrowserTab}
                />
              </div>
            </Portal>
          )}
        </Show>
        <For each={props.tabs}>
          {(tab) => (
            <div class="flex-1 min-h-0" role="tabpanel" hidden={active() !== tab}>
              <WebBrowserTab tab={tab} />
            </div>
          )}
        </For>
      </div>
    </aside>
  )
}
