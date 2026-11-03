import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Tabs } from "@stodex-ai/ui/tabs"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { useLanguage } from "@/context/language"
import { useSessionLayout } from "@/pages/session/session-layout"

// Drafts and narrow layouts have no full session workbench.
export function WebBrowserSidebar(props: { tabs: string[] }) {
  const language = useLanguage()
  const panel = useSessionLayout()
  const active = () => props.tabs.find(tab => tab === panel.tabs().active()) ?? props.tabs[0]
  return (
    <aside class="web-browser-sidebar" aria-label={language.t("session.workbench.browser")}>
      <Tabs value={active()} onChange={tab => panel.tabs().setActive(tab)} class="h-full flex flex-col">
        <div class="flex items-center gap-1 border-b border-border-weak-base px-2">
          <Tabs.List class="min-w-0 overflow-x-auto">
            <For each={props.tabs}>
              {tab => (
                <Tabs.Trigger value={tab} onMiddleClick={() => panel.tabs().close(tab)} closeButton={
                  <IconButton icon="close-small" variant="ghost" aria-label={language.t("common.closeTab")} onClick={() => panel.tabs().close(tab)} />
                }>
                  {language.t("session.workbench.browser")}
                </Tabs.Trigger>
              )}
            </For>
          </Tabs.List>
          <IconButton icon="plus-small" variant="ghost" aria-label={language.t("web.header.newTab")} onClick={panel.openBrowserTab} />
        </div>
        <For each={props.tabs}>
          {tab => <div class="flex-1 min-h-0" role="tabpanel" hidden={active() !== tab}><WebBrowserTab /></div>}
        </For>
      </Tabs>
    </aside>
  )
}

export function WebBrowserTab() {
  const language = useLanguage()
  const [state, setState] = createStore({ address: "", url: "", invalid: false })
  return (
    <section class="web-browser-tab" data-component="web-browser-tab">
      <form
        class="web-browser-address"
        onSubmit={(event) => {
          event.preventDefault()
          const input = state.address.trim()
          const url = URL.canParse(input)
            ? new URL(input)
            : URL.canParse(`https://${input}`)
              ? new URL(`https://${input}`)
              : undefined
          if (!input || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
            return setState("invalid", true)
          setState({ url: url.href, address: url.href, invalid: false })
        }}
      >
        <input
          aria-label={language.t("session.workbench.address")}
          placeholder="https://"
          value={state.address}
          aria-invalid={state.invalid}
          onInput={(event) => setState({ address: event.currentTarget.value, invalid: false })}
        />
        <button type="submit">{language.t("session.workbench.go")}</button>
        <Show when={state.url}>
          <a
            href={state.url}
            target="_blank"
            rel="noopener noreferrer"
            title={language.t("session.workbench.external")}
          >
            ↗
          </a>
        </Show>
      </form>
      <Show when={state.invalid}>
        <p role="alert" class="web-browser-empty">
          {language.t("session.workbench.invalidAddress")}
        </p>
      </Show>
      <Show when={state.url} fallback={<p class="web-browser-empty">{language.t("session.workbench.browserHint")}</p>}>
        <iframe
          class="web-workbench-frame"
          title={language.t("session.workbench.browser")}
          src={state.url}
          sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads"
          referrerpolicy="no-referrer"
        />
      </Show>
    </section>
  )
}
