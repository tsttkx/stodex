import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist"
import workerURL from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import { useLanguage } from "@/context/language"

GlobalWorkerOptions.workerSrc = workerURL

export default function WebPdfPreview(props: {
  blob: Blob
  saved?: { page: number; zoom: number }
  onChange: (view: { page: number; zoom: number }) => void
}) {
  const language = useLanguage()
  const [state, setState] = createStore({
    page: 1,
    pages: 0,
    zoom: 1,
    width: 500,
    ratio: 4 / 3,
    ready: false,
    error: "",
  })
  const pages = createMemo(() => Array.from({ length: state.pages }, (_, index) => index + 1))
  const elements = new Map<number, HTMLDivElement>()
  const visible = new Map<number, HTMLDivElement>()
  let host!: HTMLDivElement
  let document: PDFDocumentProxy | undefined
  let task: ReturnType<typeof getDocument> | undefined
  let disposed = false
  let frame = 0
  let position = 0
  const updatePage = () => {
    if (disposed) return
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const top = host.getBoundingClientRect().top
      const center = top + host.clientHeight / 2
      const current = Array.from(visible).find(([, element]) => {
        const rect = element.getBoundingClientRect()
        return rect.top <= center && rect.bottom > center
      })
      if (host.scrollTop < 2) setState("page", 1)
      else if (current) setState("page", current[0])
    })
  }
  const goToPage = (page: number) => {
    const target = elements.get(page)
    if (!target) return
    setState("page", page)
    host.scrollTo({ top: Math.max(0, target.offsetTop - 24), behavior: "instant" })
  }
  const zoomTo = (zoom: number) => {
    const page = state.page
    setState("zoom", zoom)
    cancelAnimationFrame(position)
    position = requestAnimationFrame(() => goToPage(page))
  }
  onMount(() => {
    const observer = new ResizeObserver(() => setState("width", Math.max(100, host.clientWidth - 48)))
    observer.observe(host)
    onCleanup(() => observer.disconnect())
    void props.blob
      .arrayBuffer()
      .then(async (data) => {
        if (disposed) return
        task = getDocument({ data: new Uint8Array(data) })
        const loaded = await task.promise
        const first = await loaded.getPage(1)
        if (disposed) return
        document = loaded
        const viewport = first.getViewport({ scale: 1 })
        setState({
          pages: loaded.numPages,
          ratio: viewport.height / viewport.width,
          ready: true,
          page: Math.max(1, Math.min(loaded.numPages, props.saved?.page ?? 1)),
          zoom: Math.max(0.5, Math.min(3, props.saved?.zoom ?? 1)),
        })
        if (state.page > 1) {
          const page = state.page
          position = requestAnimationFrame(() => goToPage(page))
        }
      })
      .catch((error: unknown) => {
        if (!disposed) setState("error", error instanceof Error ? error.message : String(error))
      })
  })
  createEffect(() => {
    if (state.ready) props.onChange({ page: state.page, zoom: state.zoom })
  })
  onCleanup(() => {
    disposed = true
    cancelAnimationFrame(frame)
    cancelAnimationFrame(position)
    void task?.destroy()
  })
  return (
    <div class="web-pdf-preview" data-component="web-pdf-preview">
      <div class="web-pdf-toolbar">
        <div class="web-pdf-controls">
          <button
            type="button"
            aria-label={language.t("web.fileCard.previousPage")}
            disabled={state.page <= 1}
            onClick={() => goToPage(state.page - 1)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          <span class="web-pdf-page-count" aria-live="polite">
            {state.page} <span>/</span> {state.pages || "—"}
          </span>
          <button
            type="button"
            aria-label={language.t("web.fileCard.nextPage")}
            disabled={state.page >= state.pages}
            onClick={() => goToPage(state.page + 1)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <path d="m9 6 6 6-6 6" />
            </svg>
          </button>
        </div>
        <div class="web-pdf-controls">
          <button
            type="button"
            aria-label={language.t("web.fileCard.zoomOut")}
            disabled={state.zoom <= 0.5}
            onClick={() => zoomTo(Math.max(0.5, state.zoom - 0.25))}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <path d="M5 12h14" />
            </svg>
          </button>
          <button class="web-pdf-zoom" type="button" onClick={() => zoomTo(1)}>
            {state.zoom === 1 ? language.t("web.fileCard.fitWidth") : `${Math.round(state.zoom * 100)}%`}
          </button>
          <button
            type="button"
            aria-label={language.t("web.fileCard.zoomIn")}
            disabled={state.zoom >= 3}
            onClick={() => zoomTo(Math.min(3, state.zoom + 0.25))}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <path d="M5 12h14M12 5v14" />
            </svg>
          </button>
        </div>
      </div>
      <div class="web-pdf-pages" ref={host} tabIndex={0} data-scrollable onScroll={updatePage}>
        <Show when={state.error}>
          <p role="alert">
            {language.t("web.fileCard.unavailable")}: {state.error}
          </p>
        </Show>
        <Show when={!state.error && !state.ready}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.ready && document}>
          {(pdf) => (
            <For each={pages()}>
              {(page) => (
                <PdfPage
                  document={pdf()}
                  page={page}
                  width={state.width * state.zoom}
                  ratio={state.ratio}
                  root={() => host}
                  onMount={(element) => elements.set(page, element)}
                  onVisible={(element) => {
                    if (element) visible.set(page, element)
                    else visible.delete(page)
                    updatePage()
                  }}
                />
              )}
            </For>
          )}
        </Show>
      </div>
    </div>
  )
}

function PdfPage(props: {
  document: PDFDocumentProxy
  page: number
  width: number
  ratio: number
  root: () => HTMLDivElement
  onMount: (element: HTMLDivElement) => void
  onVisible: (element: HTMLDivElement | undefined) => void
}) {
  const language = useLanguage()
  const [state, setState] = createStore({ visible: false, ratio: props.ratio, loading: true, error: "" })
  let element!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let rendering: RenderTask | undefined
  onMount(() => {
    props.onMount(element)
    const observer = new IntersectionObserver(
      ([entry]) => {
        setState("visible", entry.isIntersecting)
        props.onVisible(entry.isIntersecting ? element : undefined)
      },
      { root: props.root(), rootMargin: "800px 0px" },
    )
    observer.observe(element)
    onCleanup(() => {
      observer.disconnect()
      props.onVisible(undefined)
    })
  })
  createEffect(() => {
    if (!state.visible) return
    const width = props.width
    let stale = false
    let current: RenderTask | undefined
    const previous = rendering?.promise.catch(() => {})
    setState({ loading: true, error: "" })
    void Promise.resolve(previous)
      .then(() => props.document.getPage(props.page))
      .then((page) => {
        if (stale) return
        const original = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: width / original.width })
        setState("ratio", original.height / original.width)
        const ratio = Math.min(window.devicePixelRatio || 1, 2)
        canvas.width = Math.ceil(viewport.width * ratio)
        canvas.height = Math.ceil(viewport.height * ratio)
        current = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] })
        rendering = current
        return current.promise
      })
      .then(() => {
        if (!stale) setState("loading", false)
      })
      .catch((error: unknown) => {
        if (!stale) setState({ loading: false, error: error instanceof Error ? error.message : String(error) })
      })
    onCleanup(() => {
      stale = true
      current?.cancel()
    })
  })
  return (
    <div
      ref={element}
      class="web-pdf-page"
      data-pdf-page={props.page}
      style={{ width: `${props.width}px`, height: `${props.width * state.ratio}px` }}
    >
      <Show when={state.visible}>
        <Show when={state.loading && !state.error}>
          <span class="web-pdf-page-status">
            <WebLoading />
          </span>
        </Show>
        <Show when={state.error}>
          <span class="web-pdf-page-status" role="alert">
            {language.t("web.fileCard.unavailable")}: {state.error}
          </span>
        </Show>
        <canvas ref={canvas} aria-label={`${language.t("web.fileCard.pdf")} ${props.page}`} hidden={!!state.error} />
      </Show>
    </div>
  )
}
