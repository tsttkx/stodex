import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createEffect, createMemo, createResource, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import {
  addBlankSlide, addSlideComment, addSlideImage, addSlideTextBox, copyShape, duplicateSlideAt, emu, getCommentAuthor, getCommentText,
  getParagraphPropertiesEffective, getShapeBodyPrEffective,
  getShapeBoundsResolved, getShapeId, getShapeKind, getShapeName, getShapeRotation, getShapeRunFormatEffective,
  getShapeParagraphCount, getShapeParagraphElements, getShapeRunCount, getShapeRunHyperlink, getShapeText,
  getSlideAt, getSlideComments, getSlideCount, getSlideShapes, getSlideSize, isShapeHidden, isShapeLocked,
  isShapePlaceholder, isShapeTextBox, loadPresentation, moveSlide, removeShape, savePresentation,
  setParagraphAlignment, setShapeAlignment, setShapeHyperlink, setShapeParagraphs, setShapeText, setShapeTextFormat,
  type SlideShapeData, type TextFormat,
} from "@office-kit/pptx"
import { renderSlideToSvg } from "@office-kit/pptx-preview"
import { filePreviewBlob } from "../web-file-card"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { Icon } from "@stodex-ai/ui/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { getFilename } from "@stodex-ai/core/util/path"
import { WebLoading } from "../web-loading"
import { downloadWebFile } from "../web-file-actions"
import { libraryAutosave, type LibraryAutosave } from "./library-autosave"
import { useWorkbenchText } from "./copy"
import { WorkbenchSheet } from "./sheet"
import LibrarySlideInsert from "./library-slide-insert"
import { removeLibrarySlideContent } from "./library-slide-media"
import { LibrarySlideObjects } from "./library-slide-objects"
import { mountSlideTextLayout } from "./library-slide-text-layout"
import "./library-slide-tools.css"

const alignments = ["left", "center", "right", "justify"] as const
const alignmentLabels = { left: "librarySlideAlignLeft", center: "librarySlideAlignCenter", right: "librarySlideAlignRight", justify: "librarySlideAlignJustify" } as const
const fonts = ["Arial", "Aptos", "Calibri", "Georgia", "Microsoft YaHei", "Noto Sans CJK SC", "Times New Roman", "Verdana"]

function slideAlignment(value: string | null | undefined): (typeof alignments)[number] {
  if (value === "ctr" || value === "center") return "center"
  if (value === "r" || value === "right") return "right"
  if (value === "just" || value === "justify") return "justify"
  return "left"
}

export default function LibrarySlides(props: {
  path: string
  zoom: number
  disabled: boolean
  toolbar?: HTMLElement
  saveToolbar?: HTMLElement
  onAutosave?: (handle?: LibraryAutosave) => void
  onDirtyChange?: (dirty: boolean) => void
  onSave: (document: Blob, path: string) => Promise<boolean>
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const file = useFile()
  const [state, set] = createStore({
    slide: 0, version: 0, editing: undefined as number | undefined, text: "", dirty: false, saving: false, exportingPdf: false, error: "",
    start: 0, end: 0, more: false, dialog: undefined as "link" | "comments" | undefined, dialogText: "", dialogError: "",
    textVersion: 0, guides: [] as string[], measuredText: false,
  })
  let upload: HTMLInputElement | undefined
  let canvas: HTMLDivElement | undefined
  let textInput: HTMLTextAreaElement | undefined
  let textLayout: ReturnType<typeof mountSlideTextLayout>
  let editPoint: { x: number; y: number } | undefined
  let selectionDrag: { pointer: number; anchor: number } | undefined
  let textHistory: { baseline: SlideShapeData; values: string[]; index: number } | undefined
  let dialogTrigger: HTMLElement | undefined
  const exportLifetime = new AbortController()
  onCleanup(() => exportLifetime.abort())
  const content = () => file.get(props.path)
  const [deck] = createResource(() => {
    const binary = content()?.content
    return binary ? { binary, path: props.path } : false
  }, ({ binary, path }) => filePreviewBlob(path, binary).arrayBuffer().then((bytes) => loadPresentation(bytes)).catch(() => null))
  createEffect(() => {
    const loaded = deck()
    if (!loaded) return
    const last = Math.max(0, getSlideCount(loaded) - 1)
    if (state.slide > last) set("slide", last)
  })
  const current = () => deck.latest
  const count = createMemo(() => {
    state.version
    const data = current()
    return data ? getSlideCount(data) : 0
  })
  const slide = createMemo(() => {
    state.version
    const data = current()
    return data ? getSlideAt(data, state.slide) : undefined
  })
  const size = () => {
    const data = current()
    return data ? getSlideSize(data) : undefined
  }
  const svg = createMemo(() => {
    state.version
    state.textVersion
    const data = current()
    const page = slide()
    if (!data || !page) return
    try { return renderSlideToSvg(data, page, { textLayout: "svg" }) }
    catch { return }
  })
  const image = createMemo(() => {
    const source = svg()
    if (!source) return
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
  })
  const boxes = createMemo(() => {
    state.version
    const data = current()
    const page = slide()
    const dimensions = size()
    if (!data || !page || !dimensions) return []
    return getSlideShapes(page).flatMap((shape) => {
      if (getShapeKind(shape) !== "shape" || isShapeHidden(shape) || isShapeLocked(shape)) return []
      const text = getShapeText(shape)
      if (!text && !isShapePlaceholder(shape) && !isShapeTextBox(shape)) return []
      const bounds = getShapeBoundsResolved(data, shape)
      if (!bounds || bounds.w <= 0 || bounds.h <= 0) return []
      const hasParagraph = getShapeParagraphCount(shape) > 0
      const run = hasParagraph ? getShapeRunFormatEffective(data, shape, 0, getShapeRunCount(shape, 0) ? 0 : null) : {}
      const body = getShapeBodyPrEffective(data, shape)
      const align = hasParagraph ? getParagraphPropertiesEffective(data, shape, 0).align : undefined
      const percent = (x: number, total: number) => `${100 * x / total}%`
      const padding = (value: number) => `${100 * value / dimensions.width}cqw`
      return [{
        shape, id: getShapeId(shape), label: text || getShapeName(shape) || t("librarySlideText"), text, run,
        geometry: {
          left: percent(bounds.x, dimensions.width), top: percent(bounds.y, dimensions.height),
          width: percent(bounds.w, dimensions.width), height: percent(bounds.h, dimensions.height),
          transform: `rotate(${getShapeRotation(shape)}deg)`,
        },
        typography: {
          "font-family": run.font || "Arial, sans-serif",
          "font-size": padding((run.size ?? 18) * 12700),
          "font-weight": run.bold ? 700 : 400, "font-style": run.italic ? "italic" : "normal",
          "caret-color": run.color && /^[\da-f]{6}$/i.test(run.color) ? `#${run.color}` : "#18191c",
          "text-align": slideAlignment(align),
          padding: [body.margins.top ?? 45720, body.margins.right ?? 91440, body.margins.bottom ?? 45720,
            body.margins.left ?? 91440].map(padding).join(" "),
        } satisfies JSX.CSSProperties,
      }]
    })
  })
  const selected = () => boxes().find((box) => box.id === state.editing)
  const updateGuides = () => set("guides", textLayout?.guides(state.start, state.end) ?? [])
  const pointPosition = (event: { clientX: number; clientY: number }) =>
    textLayout?.positionAt({ x: event.clientX, y: event.clientY })
  const updateSelection = (field: HTMLTextAreaElement, start: number, end = start) => {
    field.setSelectionRange(Math.min(start, end), Math.max(start, end), start <= end ? "forward" : "backward")
    set({ start: field.selectionStart, end: field.selectionEnd })
  }
  const refreshTextLayout = () => {
    textLayout?.dispose()
    const box = selected()
    const source = svg()
    textLayout = box && canvas && source ? mountSlideTextLayout(canvas, source, box.id,
      getShapeParagraphElements(box.shape).map((elements) =>
        elements.map((entry) => entry.kind === "br" ? "\n" : entry.text).join("")),
    ) : undefined
    set("measuredText", !!textLayout)
    const input = textInput
    if (input?.isConnected && editPoint) {
      const offset = textLayout?.positionAt(editPoint)
      editPoint = undefined
      if (offset !== undefined) updateSelection(input, offset)
    }
    updateGuides()
  }
  createEffect(on([() => state.editing, svg], refreshTextLayout))
  createEffect(on([() => state.start, () => state.end], updateGuides))
  onCleanup(() => textLayout?.dispose())
  createEffect(() => props.onDirtyChange?.(state.dirty))
  onCleanup(() => props.onDirtyChange?.(false))
  const boxNames = createMemo(() => new Map(boxes().map((box) => [box.id, box.label])))
  const range = () => state.start < state.end ? { start: state.start, end: state.end } : undefined
  const textContext = createMemo(() => {
    state.textVersion
    const entry = selected()
    const data = current()
    if (!entry || !data) return
    const textRange = range()
    let offset = 0
    const paragraphs = getShapeParagraphElements(entry.shape).map((elements, paragraph) => {
      const start = offset
      let n = 0
      const runs = elements.flatMap((element) => {
        const start = offset
        offset += element.kind === "br" ? 1 : element.text.length
        if (element.kind !== "r") return []
        const index = n++
        if (textRange ? start >= textRange.end || offset <= textRange.start : state.start < start || state.start > offset) return []
        return [{
          format: getShapeRunFormatEffective(data, entry.shape, paragraph, index),
          link: getShapeRunHyperlink(entry.shape, paragraph, index),
        }]
      })
      const end = offset++
      return { start, end, paragraph, runs }
    })
    const touched = paragraphs.filter((line) => textRange
      ? line.start < textRange.end && line.end >= textRange.start
      : line.start <= state.start && line.end >= state.start)
    const active = touched[0] ?? paragraphs.at(-1)
    const runs = (textRange ? touched : active ? [active] : []).flatMap((line) => line.runs)
    const formats = runs.length ? runs.map((run) => run.format) : [entry.run]
    return {
      format: formats[0],
      bold: formats.every((format) => format.bold),
      italic: formats.every((format) => format.italic),
      underline: formats.every((format) => format.underline && format.underline !== "none"),
      strike: formats.every((format) => format.strike && format.strike !== "noStrike"),
      link: runs.every((run) => run.link === runs[0]?.link) ? runs[0]?.link : undefined,
      align: slideAlignment(active ? getParagraphPropertiesEffective(data, entry.shape, active.paragraph).align : undefined),
      paragraphs: touched.map((paragraph) => paragraph.paragraph),
    }
  })
  const comments = createMemo(() => {
    state.version
    const page = slide()
    return page ? getSlideComments(page) : []
  })
  let editRevision = 0
  const changed = () => {
    editRevision++
    if (props.onAutosave) autosave.schedule()
  }
  const modified = () => {
    set({ dirty: true, version: state.version + 1 })
    changed()
  }
  const commit = () => {
    if (state.editing === undefined) return
    editPoint = undefined
    selectionDrag = undefined
    textHistory = undefined
    // Text is written to the in-memory shape while typing. Refresh thumbnails once on exit.
    set({ editing: undefined, more: false, textVersion: 0, version: state.version + (state.textVersion ? 1 : 0) })
  }
  const selectSlide = (index: number) => {
    commit()
    set("slide", index)
  }
  const deleteObject = (shape: SlideShapeData) => {
    const data = current()
    const page = slide()
    if (!data || !page || props.disabled) return
    commit()
    try {
      removeLibrarySlideContent(data, page, shape)
      set("error", "")
      modified()
    } catch (error) {
      set("error", error instanceof Error ? error.message : String(error))
    }
  }
  const editText = (id: number, point?: { x: number; y: number }) => {
    const entry = boxes().find((box) => box.id === id)
    if (!entry || state.editing === id) return
    commit()
    editPoint = point
    set({ editing: id, text: entry.text, start: entry.text.length, end: entry.text.length })
  }
  const changeText = (field: HTMLTextAreaElement, inputType: string) => {
    const entry = selected()
    const page = slide()
    const text = field.value
    if (entry && page && text !== state.text) {
      // Take the snapshot on the first actual edit. A removed copy retains its
      // paragraph XML and same-slide relationships without leaving an extra object.
      if (!textHistory) {
        const baseline = copyShape(page, entry.shape)
        removeShape(baseline)
        textHistory = { baseline, values: [state.text], index: 0 }
      }
      const history = textHistory
      const next = inputType === "historyUndo"
        ? history.values.findLastIndex((value, index) => index < history.index && value === text)
        : inputType === "historyRedo"
          ? history.values.findIndex((value, index) => index > history.index && value === text)
          : text === history.values[0] ? 0 : -1
      if (next < 0) {
        setShapeText(entry.shape, text, { preserveFormatting: true })
        history.values.splice(history.index + 1, history.values.length, text)
        history.index++
      }
      if (next >= 0) {
        // Replaying the actual edits keeps formatting between disjoint changes.
        // A plain text undo alone cannot reconstruct a deleted run or hyperlink.
        setShapeParagraphs(entry.shape, { source: history.baseline })
        for (const value of history.values.slice(1, next + 1)) {
          setShapeText(entry.shape, value, { preserveFormatting: true })
        }
        history.index = next
      }
      set({ text, textVersion: state.textVersion + 1, dirty: true })
      changed()
    }
    set({ start: field.selectionStart, end: field.selectionEnd })
  }
  const slideAction = (action: "duplicate" | "delete" | -1 | 1) => {
    const data = current()
    const page = slide()
    if (!data || !page || props.disabled) return
    const index = state.slide
    const slides = count()
    if (action === "delete" && slides < 2) return
    if (typeof action === "number" && (index + action < 0 || index + action >= slides)) return
    commit()
    try {
      if (action === "duplicate") {
        duplicateSlideAt(data, index + 1, page)
        set("slide", index + 1)
      }
      if (action === "delete") {
        removeLibrarySlideContent(data, page, "slide")
        set("slide", Math.min(index, slides - 2))
      }
      if (typeof action === "number") {
        moveSlide(data, page, index + action)
        set("slide", index + action)
      }
      modified()
    } catch (error) {
      set("error", error instanceof Error ? error.message : String(error))
    }
  }
  const slideKeys = (event: KeyboardEvent) => {
    if (!canvas || document.fullscreenElement !== canvas || event.defaultPrevented || event.isComposing) return
    if (event.key === "Escape") {
      event.preventDefault()
      void document.exitFullscreen().catch((error: unknown) => set("error", String(error)))
      return
    }
    const next = event.key === "ArrowLeft" ? state.slide - 1 : event.key === "ArrowRight" ? state.slide + 1 : -1
    if (next < 0 || next >= count()) return
    event.preventDefault()
    selectSlide(next)
  }
  onMount(() => {
    const leaveText = (event: Event) => {
      const target = event.target
      if (state.editing === undefined || state.dialog || !(target instanceof Element) ||
        target === document.body || target === textInput || target.closest("[data-slide-format]")) return
      commit()
    }
    // Closing a portalled menu briefly blurs focus to nowhere. End editing only
    // when the pointer or keyboard actually moves to a different control.
    document.addEventListener("pointerdown", leaveText, true)
    document.addEventListener("focusin", leaveText, true)
    window.addEventListener("keydown", slideKeys, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", leaveText, true)
      document.removeEventListener("focusin", leaveText, true)
      window.removeEventListener("keydown", slideKeys, true)
    })
  })
  const formatText = (format: TextFormat) => {
    const entry = selected()
    if (!entry || props.disabled) return
    setShapeTextFormat(entry.shape, format, { range: range() })
    textHistory = undefined
    modified()
  }
  const alignText = (alignment: (typeof alignments)[number]) => {
    const entry = selected()
    if (!entry || props.disabled) return
    if (range()) textContext()?.paragraphs.forEach((index) => setParagraphAlignment(entry.shape, index, alignment))
    if (!range()) setShapeAlignment(entry.shape, alignment)
    textHistory = undefined
    modified()
  }
  const FormatMenu = (props: {
    label: string; value: string; options: string[]; display?: (value: string) => string
    alignment?: boolean; onChange: (value: string) => void
  }) => {
    let trigger: HTMLButtonElement | undefined
    return (
      <MenuV2 placement="bottom-start" gutter={5}>
        <MenuV2.Trigger ref={trigger} class="wb-slide-format-choice" aria-label={props.label} title={props.label}>
          <Show when={props.alignment} fallback={<span>{props.display?.(props.value) ?? props.value}</span>}>
            <span class="wb-slide-alignment-icon" data-alignment={props.value} aria-hidden="true"><i /><i /><i /></span>
          </Show>
          <Icon name="chevron-down" size="small" />
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-slide-choice-menu" data-slide-format=""
            onCloseAutoFocus={(event) => {
              if (!textInput?.isConnected) return
              event.preventDefault()
              // The menu restores its trigger after dismissing. Return to the text
              // only if focus stayed there or fell to the document.
              requestAnimationFrame(() => {
                if (textInput?.isConnected && (document.activeElement === trigger || document.activeElement === document.body)) {
                  textInput.focus({ preventScroll: true })
                }
              })
            }}>
            <MenuV2.RadioGroup value={props.value} onChange={props.onChange}>
              <For each={props.options}>{(option) =>
                <MenuV2.RadioItem closeOnSelect value={option}>{props.display?.(option) ?? option}</MenuV2.RadioItem>
              }</For>
            </MenuV2.RadioGroup>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    )
  }
  const openDialog = (dialog: "link" | "comments", trigger: HTMLElement) => {
    dialogTrigger = trigger
    set({ dialog, dialogText: dialog === "link" ? textContext()?.link ?? "" : "", dialogError: "", more: false })
  }
  const closeDialog = () => {
    set("dialog", undefined)
    textInput?.focus({ preventScroll: true })
  }
  const saveLink = (remove = false) => {
    const entry = selected()
    if (!entry || props.disabled) return
    const url = remove ? null : URL.parse(state.dialogText.trim())
    if (!remove && (!url || !["https:", "http:", "mailto:"].includes(url.protocol))) {
      set("dialogError", t("librarySlideLinkInvalid"))
      return
    }
    setShapeHyperlink(entry.shape, url?.href ?? null, undefined, { range: range() })
    textHistory = undefined
    modified()
    closeDialog()
  }
  const addComment = () => {
    const page = slide()
    const text = state.dialogText.trim()
    if (!page || !text || props.disabled) return
    const data = current()
    const entry = selected()
    const bounds = data && entry ? getShapeBoundsResolved(data, entry.shape) : undefined
    addSlideComment(page, {
      author: { name: "Stodex", initials: "S" },
      text,
      position: bounds ? { x: Math.round(bounds.x), y: Math.round(bounds.y) } : undefined,
    })
    set("dialogText", "")
    modified()
  }
  const newSlide = () => {
    const data = current()
    if (!data || props.disabled) return
    commit()
    addBlankSlide(data)
    set("slide", getSlideCount(data) - 1)
    modified()
  }
  const addText = () => {
    const page = slide()
    const dimensions = size()
    if (!page || !dimensions || props.disabled) return
    commit()
    const shape = addSlideTextBox(page, {
      x: emu(dimensions.width * 0.14), y: emu(dimensions.height * 0.18),
      w: emu(dimensions.width * 0.6), h: emu(dimensions.height * 0.22), text: "",
    })
    setShapeTextFormat(shape, { font: "Arial", size: 24 })
    modified()
    set({ editing: getShapeId(shape), text: "", start: 0, end: 0 })
  }
  const addImage = async (asset: File) => {
    const page = slide()
    const dimensions = size()
    const format = asset.type === "image/png" ? "png" : asset.type === "image/jpeg" ? "jpeg" : undefined
    if (!page || !dimensions || !format || props.disabled) return
    commit()
    const bytes = new Uint8Array(await asset.arrayBuffer())
    if (slide() !== page || props.disabled) return
    addSlideImage(page, bytes, {
      x: emu(dimensions.width * 0.2), y: emu(dimensions.height * 0.24),
      w: emu(dimensions.width * 0.6), h: emu(dimensions.height * 0.52), format, fit: "contain",
    })
    modified()
  }
  const autosave = libraryAutosave(() => state.dirty, async () => {
    const data = current()
    if (!data || props.disabled) return false
    const revision = editRevision
    const path = props.path
    set({ saving: true, error: "" })
    try {
      const bytes = await savePresentation(data)
      if (!await props.onSave(new Blob([new Uint8Array(bytes)]), path)) return false
      if (revision === editRevision) set("dirty", false)
      return true
    } catch (error) {
      set("error", error instanceof Error ? error.message : String(error))
      return false
    } finally {
      set("saving", false)
    }
  })
  props.onAutosave?.(autosave)
  onCleanup(() => { autosave.cancel(); props.onAutosave?.(undefined) })
  const save = autosave.flush
  const thumbnail = (index: number) => {
    const data = current()
    const page = data && getSlideAt(data, index)
    if (!data || !page) return
    try {
      const svg = renderSlideToSvg(data, page, { textLayout: "svg" })
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    } catch { return }
  }
  const exportPdf = async () => {
    const data = current()
    if (!data || state.exportingPdf || state.saving) return
    commit()
    const path = props.path
    const version = state.version
    const title = getFilename(path).replace(/\.pptx$/i, "")
    set({ exportingPdf: true, error: "" })
    try {
      const { renderPresentationPdf } = await import("./library-slide-pdf")
      const pdf = await renderPresentationPdf(data, title, exportLifetime.signal)
      if (exportLifetime.signal.aborted || props.path !== path) return
      if (current() !== data || state.version !== version) return set("error", t("librarySlidePdfChanged"))
      downloadWebFile(pdf, `${title}.pdf`)
    } catch (error) {
      if (!exportLifetime.signal.aborted) set("error", error instanceof Error ? error.message : String(error))
    } finally {
      if (!exportLifetime.signal.aborted) set("exportingPdf", false)
    }
  }
  const tools = () => (
        <div class="wb-inline-tools" role="group" aria-label={t("librarySlideTools")}>
          <button type="button" title={t("libraryAddSlide")} aria-label={t("libraryAddSlide")}
            disabled={!count() || props.disabled} onClick={newSlide}><Icon name="plus" size="small" /></button>
          <button type="button" title={t("librarySlideText")} aria-label={t("librarySlideText")}
            disabled={!slide() || props.disabled} onClick={addText}><span class="wb-text-tool" aria-hidden="true">T</span></button>
          <button type="button" title={t("libraryImage")} aria-label={t("libraryImage")}
            disabled={!slide() || props.disabled} onClick={() => upload?.click()}><Icon name="photo" size="small" /></button>
          <LibrarySlideInsert slide={slide()} size={size()} disabled={props.disabled}
            onBeforeInsert={commit} onInsert={modified} onError={(message) => set("error", message)} />
          <button class="wb-slide-comment-tool" type="button" onClick={(event) => openDialog("comments", event.currentTarget)}
            disabled={!slide() || state.saving}><Icon name="comment" size="small" />{t("libraryBlockCommentTitle")}</button>
          <input hidden type="file" accept="image/png,image/jpeg" ref={upload}
            onChange={(event) => {
              const asset = event.currentTarget.files?.[0]
              event.currentTarget.value = ""
              if (asset) void addImage(asset).catch((error: unknown) => set("error", String(error)))
            }} />
        </div>
  )
  const saves = () => (
        <div class="wb-slide-save">
          <button type="button" class="wb-secondary" disabled={!image()} onClick={() => {
            commit()
            if (canvas) void canvas.requestFullscreen().catch((error: unknown) => set("error", String(error)))
          }}>{t("libraryPresent")}</button>
          <button type="button" class="wb-secondary" disabled={!count() || state.exportingPdf || state.saving}
            onClick={() => void exportPdf()}>{t(state.exportingPdf ? "librarySlidePdfExporting" : "librarySlidePdf")}</button>
          <span role="status">{state.saving ? t("saving") : state.dirty ? t("unsaved") : t("saved")}</span>
          <button type="button" class="wb-secondary" disabled={props.disabled || !state.dirty}
            onClick={() => void save()}>{t("save")}</button>
        </div>
  )
  return (
    <section class="wb-slide-editor" data-component="library-slide-editor" onKeyDown={(event) => {
      if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return
      event.preventDefault()
      void save()
    }}>
      <Show when={props.toolbar} fallback={tools()}>{(mount) => <Portal mount={mount()}>{tools()}</Portal>}</Show>
      <Show when={props.saveToolbar} fallback={saves()}>{(mount) => <Portal mount={mount()}>{saves()}</Portal>}</Show>
      <Show when={state.dialog === "link"}>
        <WorkbenchSheet title={t("libraryLink")} onClose={closeDialog} returnFocus={dialogTrigger}>
          <form class="wb-slide-sheet" onSubmit={(event) => { event.preventDefault(); saveLink() }}>
            <label>{t("libraryAddress")}
              <input type="text" inputMode="url" value={state.dialogText} onInput={(event) => set("dialogText", event.currentTarget.value)} />
            </label>
            <Show when={state.dialogError}><p role="alert">{state.dialogError}</p></Show>
            <div class="wb-slide-sheet-actions">
              <Show when={textContext()?.link}><button type="button" class="wb-secondary" onClick={() => saveLink(true)}>{t("librarySlideRemoveLink")}</button></Show>
              <button type="submit" class="wb-primary" disabled={!state.dialogText.trim()}>{t("save")}</button>
            </div>
          </form>
        </WorkbenchSheet>
      </Show>
      <Show when={state.dialog === "comments"}>
        <WorkbenchSheet title={t("libraryBlockComment")} onClose={closeDialog} returnFocus={dialogTrigger}>
          <form class="wb-slide-sheet" onSubmit={(event) => { event.preventDefault(); addComment() }}>
            <Show when={comments().length}>
              <ul class="wb-slide-comments">
                <For each={comments()}>{(comment) => <li><strong>{getCommentAuthor(comment).name}</strong><p>{getCommentText(comment)}</p></li>}</For>
              </ul>
            </Show>
            <Show when={!props.disabled}>
              <textarea aria-label={t("libraryBlockCommentTitle")} placeholder={t("libraryBlockCommentTitle")}
                value={state.dialogText} onInput={(event) => set("dialogText", event.currentTarget.value)} />
              <div class="wb-slide-sheet-actions">
                <button type="submit" class="wb-primary" disabled={!state.dialogText.trim()}>{t("libraryBlockCommentTitle")}</button>
              </div>
            </Show>
          </form>
        </WorkbenchSheet>
      </Show>
      <Show when={state.error || content()?.error}><p class="wb-slide-error" role="alert">{state.error || content()?.error}</p></Show>
      <Show when={count()} fallback={<Show when={!content()?.error} fallback={null}>
        <Show when={deck.loading || !content()?.loaded} fallback={<p role="alert">{language.t("web.fileCard.unavailable")}</p>}>
          <WebLoading fill />
        </Show>
      </Show>}>
        <div class="wb-slide-layout">
          <aside class="wb-slide-rail" aria-label={t("slides")}>
            <div class="wb-slide-steps">
              <button type="button" aria-label={language.t("web.fileCard.previousPage")} disabled={state.slide === 0}
                onClick={() => selectSlide(state.slide - 1)}><Icon name="chevron-left" size="small" /></button>
              <span aria-live="polite">{state.slide + 1} / {count()}</span>
              <button type="button" aria-label={language.t("web.fileCard.nextPage")} disabled={state.slide + 1 >= count()}
                onClick={() => selectSlide(state.slide + 1)}><Icon name="chevron-right" size="small" /></button>
              <MenuV2 placement="bottom-end">
                <MenuV2.Trigger aria-label={t("librarySlideActions")} title={t("librarySlideActions")}
                  disabled={props.disabled}><InterfaceIcon name="ellipsis" size={14} /></MenuV2.Trigger>
                <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
                  <MenuV2.Item onSelect={() => slideAction("duplicate")}>{t("librarySlideDuplicate")}</MenuV2.Item>
                  <MenuV2.Item disabled={state.slide === 0} onSelect={() => slideAction(-1)}>{t("librarySlideMoveEarlier")}</MenuV2.Item>
                  <MenuV2.Item disabled={state.slide + 1 >= count()} onSelect={() => slideAction(1)}>{t("librarySlideMoveLater")}</MenuV2.Item>
                  <MenuV2.Separator />
                  <MenuV2.Item disabled={count() < 2} onSelect={() => slideAction("delete")}>{t("librarySlideDelete")}</MenuV2.Item>
                </MenuV2.Content></MenuV2.Portal>
              </MenuV2>
            </div>
            <For each={Array.from({ length: count() }, (_, index) => index)}>
              {(index) => (
                <button type="button" class="wb-slide-thumbnail" aria-current={state.slide === index ? "true" : undefined}
                  aria-label={`${t("librarySlideLabel")} ${index + 1}`} onClick={() => selectSlide(index)}>
                  <span>{index + 1}</span>
                  <img alt="" loading="lazy" src={(state.version, thumbnail(index))} />
                </button>
              )}
            </For>
            <button type="button" class="wb-slide-add" title={t("libraryAddSlide")} aria-label={t("libraryAddNextSlide")}
              disabled={props.disabled} onClick={newSlide}><Icon name="plus" size="small" /></button>
          </aside>
          <div class="wb-slide-workspace" data-scrollable>
            <Show when={image()}>{(src) =>
              <div class="wb-slide-canvas" ref={canvas} style={{
                width: `${(props.zoom || 1) * 100}%`,
                "aspect-ratio": `${size()?.width ?? 16} / ${size()?.height ?? 9}`,
              }}>
                <img alt={`${state.slide + 1} / ${count()}`} src={src()} draggable="false" />
                <Show when={slide()} keyed>{(page) =>
                  <Show when={current()}>{(presentation) =>
                    <LibrarySlideObjects presentation={presentation()} slide={page} version={state.version}
                      disabled={props.disabled} editing={state.editing} textBoxes={boxNames()}
                      onCommitText={commit} onEditText={editText} onDelete={deleteObject} onChange={modified} onError={(message) => set("error", message)} />
                  }</Show>
                }</Show>
                <Show when={selected()}>
                    {(box) => <>
                      <div class="wb-inline-tools wb-selection-tools wb-slide-format" data-slide-format=""
                        role="group" aria-label={t("libraryTextFormat")}
                        style={{ "--wb-slide-format-origin": box().geometry.left.replace("%", "cqw"), top: box().geometry.top }}>
                        <div class="wb-slide-format-row">
                          <button type="button" aria-label={t("libraryLink")} title={t("libraryLink")}
                            aria-pressed={!!textContext()?.link} disabled={!state.text}
                            onPointerDown={(event) => event.preventDefault()} onClick={(event) => openDialog("link", event.currentTarget)}>
                            <Icon name="link" size="small" />
                          </button>
                          <FormatMenu label={t("librarySlideFont")} value={textContext()?.format.font || "Arial"}
                            options={[...new Set([textContext()?.format.font || "Arial", ...fonts])]}
                            onChange={(font) => formatText({ font, fontEastAsian: font })} />
                          <input class="wb-slide-color" type="color" aria-label={t("librarySlideColor")} title={t("librarySlideColor")}
                            value={/^#[\da-f]{6}$/i.test(`#${textContext()?.format.color}`) ? `#${textContext()?.format.color}` : "#18191c"}
                            onChange={(event) => {
                              const value = event.currentTarget.value
                              if (value.startsWith("#")) formatText({ color: `#${value.slice(1)}` })
                            }} />
                          <button type="button" data-format="bold" aria-label={t("libraryBold")} title={t("libraryBold")}
                            aria-pressed={textContext()?.bold ?? false} onPointerDown={(event) => event.preventDefault()}
                            onClick={() => formatText({ bold: !textContext()?.bold })}>B</button>
                          <FormatMenu label={t("libraryFontSize")} value={String(textContext()?.format.size ?? 18)}
                            options={[...new Set([12, 16, 18, 24, 28, 32, 36, 44, 56, textContext()?.format.size ?? 18])].sort((a, b) => a - b).map(String)}
                            display={(size) => size + " " + t("librarySlidePoints")} onChange={(size) => formatText({ size: Number(size) })} />
                          <FormatMenu label={t("librarySlideAlign")} value={textContext()?.align ?? "left"} alignment
                            options={[...alignments]} display={(value) => t(alignmentLabels[value as keyof typeof alignmentLabels])}
                            onChange={(value) => { const alignment = alignments.find((entry) => entry === value); if (alignment) alignText(alignment) }} />
                          <button type="button" aria-label={t("librarySlideMoreFormats")} title={t("librarySlideMoreFormats")}
                            aria-expanded={state.more} onPointerDown={(event) => event.preventDefault()}
                            onClick={() => set("more", !state.more)}><InterfaceIcon name="ellipsis" size={14} style={{ transform: "rotate(90deg)" }} /></button>
                          <span class="wb-page-format-divider" aria-hidden="true" />
                          <button type="button" onPointerDown={(event) => event.preventDefault()}
                            onClick={(event) => openDialog("comments", event.currentTarget)}>
                            <Icon name="comment" size="small" />{t("libraryBlockComment")}
                          </button>
                        </div>
                        <Show when={state.more}>
                          <div class="wb-slide-more-formats" role="group" aria-label={t("librarySlideMoreFormats")}>
                            <button type="button" aria-pressed={textContext()?.italic ?? false} onPointerDown={(event) => event.preventDefault()}
                              onClick={() => formatText({ italic: !textContext()?.italic })}>{t("libraryItalic")}</button>
                            <button type="button" aria-pressed={textContext()?.underline ?? false} onPointerDown={(event) => event.preventDefault()}
                              onClick={() => formatText({ underline: !textContext()?.underline })}>{t("libraryUnderline")}</button>
                            <button type="button" aria-pressed={textContext()?.strike ?? false} onPointerDown={(event) => event.preventDefault()}
                              onClick={() => formatText({ strike: !textContext()?.strike })}>{t("libraryStrike")}</button>
                            <button type="button" class="wb-slide-delete-textbox" onPointerDown={(event) => event.preventDefault()}
                              onClick={() => deleteObject(box().shape)}>{t("librarySlideDeleteTextBox")}</button>
                          </div>
                        </Show>
                      </div>
                      <svg class="wb-slide-text-guides" aria-hidden="true">
                        <For each={state.guides}>{(points) => state.start === state.end
                          ? <polyline points={points} />
                          : <polygon points={points} />}</For>
                      </svg>
                      <textarea class="wb-slide-text-input" classList={{ "wb-slide-text-measured": state.measuredText && !!state.guides.length }}
                        aria-label={t("content")} style={{ ...box().geometry, ...box().typography }}
                        spellcheck={false} value={state.text}
                        onInput={(event) => changeText(event.currentTarget, event instanceof InputEvent ? event.inputType : "")}
                        onSelect={(event) => set({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd })}
                        onPointerDown={(event) => {
                          if (event.button !== 0 || !event.isPrimary || state.dialog) return
                          const offset = pointPosition(event)
                          if (offset === undefined) return
                          event.preventDefault()
                          const field = event.currentTarget
                          const anchor = event.shiftKey
                            ? field.selectionDirection === "backward" ? field.selectionEnd : field.selectionStart
                            : offset
                          selectionDrag = { pointer: event.pointerId, anchor }
                          field.focus({ preventScroll: true })
                          updateSelection(field, anchor, offset)
                          field.setPointerCapture(event.pointerId)
                        }}
                        onPointerMove={(event) => {
                          if (selectionDrag?.pointer !== event.pointerId) return
                          const offset = pointPosition(event)
                          if (offset !== undefined) updateSelection(event.currentTarget, selectionDrag.anchor, offset)
                        }}
                        onLostPointerCapture={() => { selectionDrag = undefined }}
                        ref={(element) => {
                          textInput = element
                          const resize = new ResizeObserver(updateGuides)
                          if (canvas) resize.observe(canvas)
                          onCleanup(() => resize.disconnect())
                          requestAnimationFrame(() => {
                            if (!element.isConnected) return
                            element.focus({ preventScroll: true })
                            refreshTextLayout()
                            updateSelection(element, state.start, state.end)
                          })
                        }}
                        onKeyDown={(event) => {
                          if (event.isComposing || event.key !== "Escape") return
                          event.stopPropagation()
                          if (state.more) { set("more", false); return }
                          event.preventDefault()
                          const object = canvas?.querySelector<HTMLButtonElement>(`[data-slide-object="${state.editing}"]`)
                          commit()
                          object?.focus({ preventScroll: true })
                        }} />
                    </>}
                </Show>
              </div>
            }</Show>
          </div>
        </div>
      </Show>
    </section>
  )
}
