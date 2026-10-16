import { createMemo, lazy, Match, onCleanup, Show, Suspense, Switch } from "solid-js"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { fileExtension } from "@/utils/web-file-link"
import { filePreviewBlob } from "./web-file-card"
import "./web-file-preview.css"

const WebPdfPreview = lazy(() => import("./web-pdf-preview"))

export default function WebFilePreview(props: { path: string }) {
  const file = useFile()
  const language = useLanguage()
  const state = () => file.get(props.path)
  const content = () => state()?.content
  const extension = () => fileExtension(props.path)
  const pdf = () => extension() === "pdf" || content()?.mimeType === "application/pdf"
  const text = createMemo(() => {
    const current = content()
    if (!current || pdf()) return ""
    if (current.encoding !== "base64") return current.content
    if (!current.mimeType?.startsWith("text/")) return ""
    return new TextDecoder().decode(Uint8Array.from(atob(current.content), (value) => value.charCodeAt(0)))
  })
  const blob = createMemo(() => (content() ? filePreviewBlob(props.path, content()!) : undefined))
  const image = createMemo(() => {
    const current = content()
    if (!current?.mimeType?.startsWith("image/") || current.mimeType === "image/svg+xml") return
    const url = URL.createObjectURL(blob()!)
    onCleanup(() => URL.revokeObjectURL(url))
    return url
  })
  return (
    <section class="web-file-preview" data-component="web-file-preview" aria-label={props.path}>
      <Switch>
        <Match when={state()?.error}>
          <div class="web-file-preview-notice" role="alert">
            <p>{state()?.error}</p>
            <button type="button" onClick={() => void file.preview(props.path)}>
              {language.t("web.settings.retry")}
            </button>
          </div>
        </Match>
        <Match when={state()?.loading || !state()?.loaded}>
          <div class="web-file-preview-notice" role="status">
            {language.t("common.loading")}
          </div>
        </Match>
        <Match when={pdf() && blob()}>
          <Suspense
            fallback={
              <div role="status" class="web-file-preview-notice">
                {language.t("common.loading")}
              </div>
            }
          >
            <WebPdfPreview
              blob={blob()!}
              saved={file.pdf(props.path)}
              onChange={(pdf) => file.setPdf(props.path, pdf)}
            />
          </Suspense>
        </Match>
        <Match when={image()}>{(url) => <img class="web-file-preview-image" src={url()} alt={props.path} />}</Match>
        <Match when={content()?.type === "text" || content()?.mimeType?.startsWith("text/")}>
          <div
            class="web-file-preview-text"
            tabIndex={0}
            data-scrollable
            ref={(element) => {
              element.scrollTop = Number(file.scrollTop(props.path) ?? 0)
            }}
            onScroll={(event) => file.setScrollTop(props.path, event.currentTarget.scrollTop)}
          >
            <Show when={["md", "markdown"].includes(extension())} fallback={<pre>{text()}</pre>}>
              <Markdown text={text()} />
            </Show>
          </div>
        </Match>
        <Match when={true}>
          <div class="web-file-preview-notice">{language.t("web.fileCard.unsupported")}</div>
        </Match>
      </Switch>
    </section>
  )
}
