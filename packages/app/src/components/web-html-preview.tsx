import { createEffect, createResource, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { prepareHtmlPreview } from "@/utils/web-html-preview"
import { WebLoading } from "./web-loading"

export default function WebHtmlPreview(props: { path: string; text: string }) {
  const file = useFile()
  const sdk = useSDK()
  const language = useLanguage()
  const [state, setState] = createStore({ ready: false, rendered: false, error: "", attempt: 0 })
  const [html] = createResource(
    () => [props.path, props.text, state.attempt] as const,
    ([path, text, attempt]) =>
      Promise.all([
        fetch("/stodex-html-preview.html", { cache: "no-store", credentials: "omit" }).then((response) => {
          const policy = response.headers.get("content-security-policy") ?? ""
          if (
            !response.ok ||
            !policy.includes("script-src 'unsafe-inline'") ||
            response.headers.get("x-stodex-html-preview") !== "isolated-document"
          )
            throw new Error(language.t("web.file.previewUpdateRequired"))
        }),
        prepareHtmlPreview(text, path, sdk().directory, async (path) => {
          await file.load(path, { force: attempt > 0 })
          const current = file.get(path)
          if (current?.error) throw new Error(current.error)
          if (!current?.content) throw new Error(`${path} — ${language.t("web.fileCard.unavailable")}`)
          return current.draft === undefined ? current.content : { type: "text", content: current.draft }
        }),
      ])
        .then(([, html]) => html)
        .catch((error: unknown) => {
          setState("error", error instanceof Error ? error.message : String(error))
          return ""
        }),
  )
  let frame: HTMLIFrameElement | undefined
  const receive = (event: MessageEvent) => {
    if (!frame || event.source !== frame.contentWindow) return
    if (event.data?.type === "stodex-html-ready") setState("ready", true)
    if (event.data?.type === "stodex-html-rendered") setState({ rendered: true, error: "" })
  }
  window.addEventListener("message", receive)
  createEffect(() => {
    html()
    state.attempt
    const timeout = setTimeout(() => {
      if (!state.rendered && !state.error) setState("error", language.t("web.fileCard.unavailable"))
    }, 15_000)
    onCleanup(() => clearTimeout(timeout))
  })
  onCleanup(() => {
    window.removeEventListener("message", receive)
  })
  createEffect(() => {
    if (!state.ready || html.loading || !html()) return
    frame?.contentWindow?.postMessage({ type: "stodex-html-render", html: html() }, "*")
  })
  return (
    <div class="web-html-preview" data-component="web-html-preview">
      <Show when={!html.loading && html() ? { html: html()!, attempt: state.attempt } : undefined} keyed>
        {(document) => (
          <iframe
            data-preview-length={document.html.length}
            ref={(element) => {
              frame = element
              setState({ ready: false, rendered: false })
            }}
            title={props.path}
            src="/stodex-html-preview.html"
            referrerpolicy="no-referrer"
          />
        )}
      </Show>
      <Show when={state.error}>
        <div class="web-file-preview-notice" role="alert">
          <p>{state.error}</p>
          <button
            type="button"
            onClick={() => setState({ ready: false, rendered: false, error: "", attempt: state.attempt + 1 })}
          >
            {language.t("web.settings.retry")}
          </button>
        </div>
      </Show>
      <Show when={!state.rendered && !state.error}>
        <WebLoading fill />
      </Show>
    </div>
  )
}
