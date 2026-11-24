import { createMemo, createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { fileExtension, previewImageSource } from "@/utils/web-file-link"
import { useWorkbenchText } from "./copy"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import "./library-image-gallery.css"

type GalleryImage = { id: string; title: string; path?: string; revision?: string }

export default function LibraryImageGallery<Entry extends GalleryImage>(props: {
  items: readonly Entry[]
  onOpen: (item: Entry) => void
  compact?: boolean
  label?: string
}) {
  const t = useWorkbenchText()
  const images = createMemo(() => new Map(props.items.filter((item) => libraryFileIcon(item.path) === "image")
    .map((item) => [item.id, item])))
  const pending = new Map<Element, () => void>()
  const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return
      pending.get(entry.target)?.()
      pending.delete(entry.target)
      observer?.unobserve(entry.target)
    })
  }, { rootMargin: "160px" })
  onCleanup(() => observer?.disconnect())
  const observe = (element: Element, load: () => void) => {
    if (!observer) {
      load()
      return () => {}
    }
    pending.set(element, load)
    observer.observe(element)
    return () => {
      pending.delete(element)
      observer.unobserve(element)
    }
  }
  // Keep large source decodes from competing with every initially visible tile.
  const lanes = [Promise.resolve(), Promise.resolve()]
  let lane = 0
  const enqueue = (load: () => Promise<void>) => {
    lanes[lane] = lanes[lane].then(load)
    lane = (lane + 1) % lanes.length
  }

  return <ul class="wb-image-gallery" data-compact={props.compact || undefined}
    aria-label={props.label ?? t(props.compact ? "libraryReferencePhotos" : "libraryCatalogImages")}>
    <For each={Array.from(images().keys())}>{(id) =>
      <GalleryTile item={images().get(id)} observe={observe} enqueue={enqueue} onOpen={() => {
        const image = images().get(id)
        if (image) props.onOpen(image)
      }} />
    }</For>
  </ul>
}

function GalleryTile(props: {
  item?: GalleryImage
  observe: (element: Element, load: () => void) => () => void
  enqueue: (load: () => Promise<void>) => void
  onOpen: () => void
}) {
  const sdk = useSDK()
  const language = useLanguage()
  const [visible, setVisible] = createSignal(false)
  const [preview, setPreview] = createStore({ source: "", ratio: undefined as number | undefined, failed: false })
  let tile: HTMLLIElement | undefined
  onMount(() => {
    if (tile) onCleanup(props.observe(tile, () => setVisible(true)))
  })
  createEffect(on([() => props.item?.path, () => props.item?.revision, () => sdk().client, visible], ([path, , client, showing]) => {
    if (!path || !showing) return
    const controller = new AbortController()
    const signal = controller.signal
    const image = new Image()
    onCleanup(() => {
      controller.abort()
      image.removeAttribute("src")
    })
    setPreview({ source: "", failed: false })
    props.enqueue(async () => {
      if (signal.aborted) return
      try {
        const { data } = await client.file.read({ path }, { signal, throwOnError: true })
        if (signal.aborted) return
        const source = previewImageSource(data) ?? (fileExtension(path) === "svg" && data.type === "text" && !data.encoding
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.content)}`
          : undefined)
        if (!source) throw new Error("Image preview is unavailable")
        image.src = source
        await image.decode()
        if (signal.aborted) return
        const ratio = image.naturalWidth / image.naturalHeight
        const size = Math.min(1, 560 / Math.max(image.naturalWidth, image.naturalHeight))
        const thumbnail = document.createElement("canvas")
        thumbnail.width = Math.max(1, Math.round(image.naturalWidth * size))
        thumbnail.height = Math.max(1, Math.round(image.naturalHeight * size))
        const context = thumbnail.getContext("2d")
        if (!context) throw new Error("Image preview is unavailable")
        context.drawImage(image, 0, 0, thumbnail.width, thumbnail.height)
        setPreview({ source: thumbnail.toDataURL("image/webp", 0.84), ratio })
      } catch {
        if (!signal.aborted) setPreview("failed", true)
      } finally {
        image.removeAttribute("src")
      }
    })
  }))

  return <li ref={tile} class="wb-image-gallery-entry">
    <button type="button" class="wb-image-gallery-tile" title={props.item?.title} onClick={props.onOpen}>
      <span class="wb-image-gallery-preview" style={{ "--wb-image-ratio": preview.ratio?.toString() }}
        data-unavailable={preview.failed || undefined} aria-hidden="true">
        <Show when={preview.source} fallback={<WorkbenchIcon name="image" size={21} />}>{(source) =>
          <img loading="lazy" decoding="async" src={source()} alt="" />
        }</Show>
      </span>
      <span class="wb-image-gallery-label">
        <span>{props.item?.title}</span>
        <Show when={preview.failed}><span class="wb-image-gallery-error">{language.t("web.fileCard.unavailable")}</span></Show>
      </span>
    </button>
  </li>
}
