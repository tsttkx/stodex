import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { renderAsync } from "docx-preview"
import { useLanguage } from "@/context/language"
import { WebLoading } from "./web-loading"

const documentShell = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data: blob:">
<style>
  :root { color-scheme: light; background: #f5f5f6; }
  body { margin: 0; }
  .document-frame { box-sizing: border-box; width: max-content; min-width: 100%; padding: 28px; }
  .document-frame .stodex-docx-wrapper { display: grid; justify-content: center; gap: 16px; background: none; padding: 0; }
  .document-frame[data-library] { padding-block-start: 48px; }
  .document-frame .stodex-docx-wrapper > section.stodex-docx { margin: 0; border: 1px solid #dedfe3; box-shadow: 0 2px 12px #00000012; }
  .document-frame .stodex-docx { color: #171717; }
</style>
</head><body></body></html>`

export default function WebDocxPreview(props: { blob: Blob; title: string; zoom?: number }) {
  const language = useLanguage()
  const [state, set] = createStore({
    host: undefined as Document | undefined,
    pages: undefined as HTMLElement | undefined,
    scale: 1,
    error: false,
  })
  createEffect(() => {
    const frame = state.host
    const blob = props.blob
    if (!frame?.body) return

    let active = true
    const pages = frame.createElement("div")
    const styles = frame.createElement("div")
    const content = frame.createElement("div")
    content.className = "document-frame"
    if (props.zoom !== undefined) content.dataset.library = ""
    content.append(pages)
    frame.body.replaceChildren(styles, content)
    set({ pages: undefined, scale: 1, error: false })
    // Keep document-provided links inside the inert preview. Native file
    // actions and downloads are supplied by the parent toolbar.
    const preventNavigation = (event: MouseEvent) => {
      if (event.target && "closest" in event.target && (event.target as Element).closest("a")) event.preventDefault()
    }
    frame.addEventListener("click", preventNavigation)
    frame.addEventListener("auxclick", preventNavigation)
    const observer = new ResizeObserver(() => {
      const page = pages.querySelector("section")
      if (active && page?.offsetWidth) set("scale", Math.min(1, Math.max(0.1, (frame.documentElement.clientWidth - 56) / page.offsetWidth)))
    })
    observer.observe(frame.documentElement)
    void renderAsync(blob, pages, styles, {
      className: "stodex-docx",
      renderAltChunks: false,
      useBase64URL: true,
      ignoreLastRenderedPageBreak: false,
    }).then(() => {
      if (!active) return
      const page = pages.querySelector("section")
      if (!page) {
        set("error", true)
        return
      }
      observer.observe(page)
      set("pages", pages)
    }).catch(() => {
      if (active) set("error", true)
    })
    onCleanup(() => {
      active = false
      observer.disconnect()
      frame.removeEventListener("click", preventNavigation)
      frame.removeEventListener("auxclick", preventNavigation)
    })
  })
  createEffect(() => {
    const pages = state.pages
    if (pages) pages.style.zoom = String(props.zoom || state.scale)
  })
  return (
    <div class="web-docx-preview" data-component="web-docx-preview">
      <iframe
        title={props.title}
        sandbox="allow-same-origin"
        srcdoc={documentShell}
        onLoad={(event) => set("host", event.currentTarget.contentDocument ?? undefined)}
        style={{ visibility: state.pages ? "visible" : "hidden" }}
      />
      <Show when={!state.pages}>
        <div class="web-document-preview-status">
          <Show when={state.error} fallback={<WebLoading fill />}>
            <p role="alert">{language.t("web.fileCard.invalidDocx")}</p>
          </Show>
        </div>
      </Show>
    </div>
  )
}
