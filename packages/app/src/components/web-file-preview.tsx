import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, createSignal, lazy, Match, onCleanup, Show, Suspense, Switch, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { getFilename } from "@stodex-ai/core/util/path"
import { useFile } from "@/context/file"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { ImagePreview } from "@stodex-ai/ui/image-preview"
import { useLanguage } from "@/context/language"
import { fileExtension, previewImageSource, previewMediaMime } from "@/utils/web-file-link"
import { filePreviewBlob } from "./web-file-card"
import WebMarkdownPreview, { type MarkdownEditorAttributes } from "./web-markdown-preview"
import "./web-file-preview.css"

const WebPdfPreview = lazy(() => import("./web-pdf-preview"))
const WebHtmlPreview = lazy(() => import("./web-html-preview"))
const WebDocxPreview = lazy(() => import("./web-docx-preview"))
const WebSpreadsheetPreview = lazy(() => import("./web-spreadsheet-preview"))
const WebSlidesPreview = lazy(() => import("./web-slides-preview"))

export default function WebFilePreview(props: {
  path: string
  zoom?: number
  onOpen?: () => void
  onDownload?: () => void
  markdownText?: string
  markdownEditor?: MarkdownEditorAttributes
}) {
  const file = useFile()
  const dialog = useDialog()
  const language = useLanguage()
  const state = () => file.get(props.path)
  const content = () => state()?.content
  const extension = () => fileExtension(props.path)
  const pdf = () => extension() === "pdf" || content()?.mimeType === "application/pdf"
  const docx = () => extension() === "docx"
  const sheets = () => extension() === "xlsx"
  const slides = () => extension() === "pptx"
  const media = () => previewMediaMime(props.path)
  createEffect(() => {
    if (pdf()) void WebPdfPreview.preload().catch(() => {})
  })
  const text = createMemo(() => {
    const current = content()
    if (!current || pdf()) return ""
    if (["md", "markdown", "html", "htm"].includes(extension()) && state()?.draft !== undefined) return state()!.draft!
    if (current.encoding !== "base64") return current.content
    if (!current.mimeType?.startsWith("text/")) return ""
    return new TextDecoder().decode(Uint8Array.from(atob(current.content), (value) => value.charCodeAt(0)))
  })
  const blob = createMemo(() => {
    const current = content()
    if (current && (pdf() || docx() || sheets() || slides() || media())) return filePreviewBlob(props.path, current)
  })
  const image = createMemo(() => {
    const current = content()
    if (!current) return
    if (extension() === "svg" && props.zoom !== undefined && current.type === "text") {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.content)}`
    }
    return previewImageSource(current)
  })
  const original = (message: string, alert = false) => (
    <div class="web-file-preview-notice" role={alert ? "alert" : undefined}>
      <p>{message}</p>
      <Show when={props.onOpen}>
        <button type="button" onClick={() => props.onOpen?.()}>{language.t("web.fileCard.openWith")}</button>
      </Show>
      <Show when={props.onDownload}>
        <button type="button" onClick={() => props.onDownload?.()}>{language.t("web.fileCard.download")}</button>
      </Show>
    </div>
  )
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
          <WebLoading fill />
        </Match>
        <Match when={pdf() && blob()}>
          <Suspense fallback={<WebLoading fill />}>
            <WebPdfPreview
              blob={blob()!}
              saved={file.pdf(props.path)}
              onChange={(pdf) => file.setPdf(props.path, pdf)}
            />
          </Suspense>
        </Match>
        <Match when={docx() && blob()}>
          <Suspense fallback={<WebLoading fill />}>
            <WebDocxPreview blob={blob()!} title={props.path} zoom={props.zoom} />
          </Suspense>
        </Match>
        <Match when={sheets() && blob()}>
          <Suspense fallback={<WebLoading fill />}>
            <WebSpreadsheetPreview blob={blob()!} zoom={props.zoom} />
          </Suspense>
        </Match>
        <Match when={slides() && blob()}>
          <Suspense fallback={<WebLoading fill />}>
            <WebSlidesPreview blob={blob()!} zoom={props.zoom} />
          </Suspense>
        </Match>
        <Match when={media() && blob()}>
          <WebMediaPreview blob={blob()!} kind={media()!.startsWith("video/") ? "video" : "audio"}
            label={getFilename(props.path)} fallback={() => original(language.t("web.fileCard.unavailable"), true)} />
        </Match>
        <Match when={image()}>
          {(url) => {
            const open = () => dialog.push(() => <ImagePreview src={url()} alt={getFilename(props.path)} />)
            const picture = () => <button type="button" class="web-file-preview-enlarge"
              aria-label={language.t("ui.imagePreview.alt")} onClick={open}>
              <img class="web-file-preview-image" src={url()} alt={getFilename(props.path)}
                style={props.zoom ? { zoom: props.zoom } : undefined} data-fit={!props.zoom || undefined} />
            </button>
            return <Show when={props.zoom !== undefined} fallback={picture()}>
              <div class="web-file-preview-picture" data-scrollable>{picture()}</div>
            </Show>
          }}
        </Match>
        <Match when={["html", "htm"].includes(extension())}>
          <Suspense fallback={<WebLoading fill />}>
            <WebHtmlPreview path={props.path} text={text()} />
          </Suspense>
        </Match>
        <Match when={content()?.type === "text" || content()?.mimeType?.startsWith("text/")}>
          <div
            class="web-file-preview-text"
            data-markdown={["md", "markdown"].includes(extension()) ? "" : undefined}
            tabIndex={0}
            data-scrollable
            ref={(element) => {
              element.scrollTop = Number(file.scrollTop(props.path) ?? 0)
            }}
            onScroll={(event) => file.setScrollTop(props.path, event.currentTarget.scrollTop)}
          >
            <div style={props.zoom ? { zoom: props.zoom } : undefined}>
              <Show when={["md", "markdown"].includes(extension())} fallback={<pre>{text()}</pre>}>
                <WebMarkdownPreview path={props.path} text={props.markdownText ?? text()} editor={props.markdownEditor} />
              </Show>
            </div>
          </div>
        </Match>
        <Match when={true}>
          {original(language.t(props.onDownload ? "web.fileCard.downloadOriginal" : "web.fileCard.unsupported"))}
        </Match>
      </Switch>
    </section>
  )
}

function WebMediaPreview(props: { blob: Blob; kind: "video" | "audio"; label: string; fallback: () => JSX.Element }) {
  const [failed, setFailed] = createSignal<string>()
  const url = createMemo(() => {
    const source = URL.createObjectURL(props.blob)
    onCleanup(() => URL.revokeObjectURL(source))
    return source
  })
  return (
    <Show when={failed() !== url() && url()} keyed fallback={props.fallback()}>
      {(source) => (
        <div class="web-file-preview-media" data-kind={props.kind} data-scrollable>
          <Dynamic component={props.kind} src={source} aria-label={props.label} controls preload="metadata"
            onError={() => setFailed(source)} {...(props.kind === "video" ? { playsinline: true } : {})} />
        </div>
      )}
    </Show>
  )
}
