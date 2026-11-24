import { createEffect, createMemo, createResource, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { getSlideAt, getSlideCount, loadPresentation } from "@office-kit/pptx"
import { renderSlideToSvg } from "@office-kit/pptx-preview"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { WebLoading } from "./web-loading"

export default function WebSlidesPreview(props: { blob: Blob; zoom?: number }) {
  const language = useLanguage()
  const [state, set] = createStore({ slide: 0 })
  const [presentation] = createResource(() => props.blob, (blob) =>
    blob.arrayBuffer().then((bytes) => loadPresentation(bytes)).catch(() => null),
  )
  createEffect(() => {
    props.blob
    set("slide", 0)
  })
  const count = createMemo(() => {
    const deck = presentation()
    return deck ? getSlideCount(deck) : 0
  })
  const image = createMemo(() => {
    const deck = presentation()
    const slide = deck && getSlideAt(deck, state.slide)
    if (!deck || !slide) return
    try {
      const svg = renderSlideToSvg(deck, slide, { textLayout: "svg" })
      // SVG images cannot execute slide content or navigate the app.
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    } catch {
      return
    }
  })
  return (
    <div class="web-data-preview" data-component="web-slides-preview">
      <Show when={!presentation.loading} fallback={<WebLoading fill />}>
        <Show when={count()}>
          <div class="web-data-preview-controls">
            <button type="button" aria-label={language.t("web.fileCard.previousPage")}
              disabled={state.slide === 0} onClick={() => set("slide", state.slide - 1)}>
              <Icon name="chevron-left" size="small" />
            </button>
            <span aria-live="polite">{state.slide + 1} / {count()}</span>
            <button type="button" aria-label={language.t("web.fileCard.nextPage")}
              disabled={state.slide + 1 >= count()} onClick={() => set("slide", state.slide + 1)}>
              <Icon name="chevron-right" size="small" />
            </button>
          </div>
        </Show>
        <Show when={image()} fallback={<p role="alert">{language.t("web.fileCard.unavailable")}</p>}>
          {(url) => (
            <div class="web-file-preview-picture" tabIndex={0} data-scrollable>
              <img alt={`${state.slide + 1} / ${count()}`} src={url()}
                style={{ width: `${(props.zoom || 1) * 100}%` }} />
            </div>
          )}
        </Show>
      </Show>
    </div>
  )
}
