import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"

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
