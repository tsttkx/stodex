import { Dialog as Kobalte } from "@kobalte/core/dialog"
import { createMemo, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialog } from "../context/dialog"
import { useI18n } from "../context/i18n"
import { InterfaceIcon } from "./interface-icon"

type PreviewImage = { src: string; alt?: string; filename?: string }
export type ImagePreviewProps = PreviewImage | { images: readonly PreviewImage[]; initialIndex: number }

const zoomSteps = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8]

export function ImagePreview(props: ImagePreviewProps) {
  const i18n = useI18n()
  const dialog = useDialog()
  const images = createMemo(() => "images" in props ? props.images : [props])
  const [state, setState] = createStore({
    index: "initialIndex" in props ? props.initialIndex : 0, width: 0, height: 0,
    viewportWidth: 0, viewportHeight: 0, zoom: undefined as number | undefined,
    failed: false, downloadFailed: false, dragging: false,
  })
  const current = () => images()[state.index]
  const fit = () => Math.min(1, state.viewportWidth / (state.width || 1), state.viewportHeight / (state.height || 1)) || 1
  const scale = () => state.zoom ?? fit()
  const stops = () => [...new Set([...zoomSteps, fit()])].sort((a, b) => a - b)
  const nextScale = (direction: number) => direction > 0
    ? stops().find(value => value > scale() + 0.0001)
    : stops().findLast(value => value < scale() - 0.0001)
  let stage!: HTMLDivElement
  let picture: HTMLImageElement | undefined
  let drag: { x: number; y: number; left: number; top: number } | undefined

  function zoom(value?: number, at?: { x: number; y: number }) {
    if (value === undefined || !picture || !state.width) return
    const before = picture.getBoundingClientRect()
    const view = stage.getBoundingClientRect()
    const point = at ?? { x: view.left + view.width / 2, y: view.top + view.height / 2 }
    const x = Math.max(0, Math.min(1, (point.x - before.left) / before.width))
    const y = Math.max(0, Math.min(1, (point.y - before.top) / before.height))
    setState("zoom", value === fit() ? undefined : value)
    const after = picture.getBoundingClientRect()
    stage.scrollBy(after.left + x * after.width - point.x, after.top + y * after.height - point.y)
  }
  function move(direction: number) {
    const index = state.index + direction
    if (!images()[index]) return
    // The previous/next button can disappear at either end of the gallery.
    stage.focus({ preventScroll: true })
    drag = undefined
    setState({ index, zoom: undefined, width: 0, height: 0, failed: false, downloadFailed: false, dragging: false })
    stage.scrollTo(0, 0)
  }
  async function download() {
    const selected = current()
    if (!selected) return
    setState("downloadFailed", false)
    try {
      const url = new URL(selected.src, document.baseURI)
      const response = await fetch(url)
      if (!response.ok) throw new Error("Image download failed")
      const blob = await response.blob()
      const objectURL = URL.createObjectURL(blob)
      const link = document.createElement("a")
      const extension = blob.type.split("/")[1]?.split(/[+;]/)[0]?.replace("jpeg", "jpg") || "png"
      const name = (selected.filename ?? selected.alt ?? "").split(/[\\/]/).at(-1)?.trim() ||
        (/^https?:$/.test(url.protocol) ? url.pathname.split("/").at(-1) : "") || "image"
      link.download = /\.[\w]{1,6}$/.test(name) ? name : `${name}.${extension}`
      link.href = objectURL
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(objectURL), 30_000)
    } catch {
      if (selected === current()) setState("downloadFailed", true)
    }
  }
  onMount(() => {
    const resize = () => setState({ viewportWidth: stage.clientWidth, viewportHeight: stage.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(stage)
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (event.deltaY) zoom(nextScale(-Math.sign(event.deltaY)), { x: event.clientX, y: event.clientY })
    }
    stage.addEventListener("wheel", wheel, { passive: false })
    onCleanup(() => {
      observer.disconnect()
      stage.removeEventListener("wheel", wheel)
    })
  })
  return (
    <Kobalte.Content data-component="image-preview" aria-label={i18n.t("ui.imagePreview.alt")} tabIndex={-1}
      onOpenAutoFocus={event => { event.preventDefault(); stage.focus({ preventScroll: true }) }}
      onKeyDown={event => {
        if (event.altKey || event.metaKey || event.ctrlKey) return
        switch (event.key) {
          case "ArrowLeft": move(-1); break
          case "ArrowRight": move(1); break
          case "+": case "=": zoom(nextScale(1)); break
          case "-": zoom(nextScale(-1)); break
          case "0": zoom(fit()); break
          default: return
        }
        event.preventDefault()
        event.stopPropagation()
      }}
      onClick={event => { if (event.target === event.currentTarget) dialog.close() }}>
      <div data-slot="image-preview-body" ref={stage} tabIndex={-1} data-dragging={state.dragging || undefined}
        data-pan={state.width * scale() > state.viewportWidth || state.height * scale() > state.viewportHeight || undefined}
        onClick={event => { if (event.target === stage) dialog.close() }}
        onPointerDown={event => {
          if (event.target !== picture || event.button !== 0 || !stage.hasAttribute("data-pan")) return
          drag = { x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop }
          picture!.setPointerCapture(event.pointerId)
          setState("dragging", true)
        }}
        onPointerMove={event => {
          if (drag) stage.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY)
        }}
        onLostPointerCapture={() => { drag = undefined; setState("dragging", false) }}>
        <Show when={current()} keyed>{item =>
          <img ref={picture} data-slot="image-preview-image" alt={item.alt ?? i18n.t("ui.imagePreview.alt")}
            src={item.src} draggable={false} hidden={state.failed}
            style={state.width ? { width: `${state.width * scale()}px`, height: `${state.height * scale()}px` } : undefined}
            onLoad={event => setState({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            onError={() => setState("failed", true)}
            onDblClick={event => zoom(scale() !== fit() ? fit() : fit() < 1 ? 1 : 2, { x: event.clientX, y: event.clientY })} />
        }</Show>
        <Show when={state.failed}><span role="status">{i18n.t("ui.imagePreview.unavailable")}</span></Show>
      </div>
      <div data-slot="image-preview-header">
        <button type="button" aria-label={i18n.t("ui.imagePreview.download")} title={i18n.t("ui.imagePreview.download")}
          onClick={() => void download()}><InterfaceIcon name="download" /></button>
        <Kobalte.CloseButton aria-label={i18n.t("ui.common.close")} title={i18n.t("ui.common.close")}>
          <InterfaceIcon name="x" />
        </Kobalte.CloseButton>
      </div>
      <Show when={state.index > 0}>
        <button type="button" data-slot="image-preview-prev" aria-label={i18n.t("ui.imagePreview.previous")}
          onClick={() => move(-1)}><InterfaceIcon name="arrow-left" /></button>
      </Show>
      <Show when={state.index + 1 < images().length}>
        <button type="button" data-slot="image-preview-next" aria-label={i18n.t("ui.imagePreview.next")}
          onClick={() => move(1)}><InterfaceIcon name="arrow-right" /></button>
      </Show>
      <div data-slot="image-preview-zoom">
        <button type="button" aria-label={i18n.t("ui.imagePreview.zoomOut")} disabled={!state.width || !nextScale(-1)}
          onClick={() => zoom(nextScale(-1))}><InterfaceIcon name="minus" /></button>
        <button type="button" data-slot="image-preview-scale" title={i18n.t("ui.imagePreview.fit")}
          aria-label={i18n.t("ui.imagePreview.fit")} onClick={() => zoom(fit())}>{Math.round(scale() * 100)}%</button>
        <button type="button" aria-label={i18n.t("ui.imagePreview.zoomIn")} disabled={!state.width || !nextScale(1)}
          onClick={() => zoom(nextScale(1))}><InterfaceIcon name="plus" /></button>
      </div>
      <Show when={state.downloadFailed}><p role="alert">{i18n.t("ui.imagePreview.downloadFailed")}</p></Show>
    </Kobalte.Content>
  )
}
