import { InterfaceIcon, interfaceIconMarkup } from "@stodex-ai/ui/interface-icon"
import { createEffect, For, onCleanup, onMount, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useSearchParams } from "@solidjs/router"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { sanitizeMarkdown } from "@stodex-ai/session-ui/markdown-cache"
import { Icon } from "@stodex-ai/ui/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { renderEditableMarkdown } from "@stodex-ai/ui/context/marked"
import TurndownService from "turndown"
import { isLibraryTableAnchor } from "@/pages/layout/deep-links"
import { useServerSDK } from "@/context/server-sdk"
import { usePlatform } from "@/context/platform"
import { useModels, type ModelKey } from "@/context/models"
import { ModelSelectorPopoverV2 } from "@/components/dialog-select-model"
import { previewMediaMime } from "@/utils/web-file-link"
import { WebLoading } from "../web-loading"
import { useWorkbenchText } from "./copy"
import { WorkbenchSheet } from "./sheet"
import { LibraryFormatIcon, WorkbenchIcon } from "./icon"
import LibraryTableControls, { type LibraryTableMenuKind } from "./library-table-controls"
import { LibrarySlashMenu, type LibrarySlashCommand } from "./library-slash-menu"
import { libraryFormatPosition, libraryInlineMenuPosition, libraryInlineMenuStyle, type LibraryInlineMenuPosition } from "./library-inline-menu"
import { pageVisualizationHtml, pageVisualizationRequest } from "./library-page-visualization"
import { isLibraryTableMetadata, restoreLibraryTableColumnWidths } from "./library-table"
import { applyLibraryPageBlockStyle, libraryPageBlockStyle, libraryPageBlockStyles, type LibraryPageBlockStyle } from "./library-page-formats"
import { readLibraryUploadBytes } from "./personal-library"
import { PersonalLibraryPicker, type LibraryPageReference, type LibraryPickerKey, type LibraryReference } from "./personal-library-picker"
import "./library-selection.css"

// Keep decoration outside the editable DOM so copying and saving only include the original reference.
function referenceMask(name: Parameters<typeof interfaceIconMarkup>[0]) {
  const svg = interfaceIconMarkup(name, 14).replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ')
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

const referenceIcons = {
  "--wb-reference-chat": referenceMask("message-square"),
  "--wb-reference-file": referenceMask("paperclip"),
  "--wb-reference-page": referenceMask("file-text"),
  "--wb-reference-folder": referenceMask("folder"),
  "--wb-reference-space": referenceMask("layers"),
}

const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" })
markdown.keep(["u", "sup", "sub", "kbd", "mark", "details", "summary"])
markdown.addRule("strikethrough", {
  filter: (node) => ["DEL", "S", "STRIKE"].includes(node.nodeName),
  replacement: (content) => `~~${content}~~`,
})
markdown.addRule("inlineCodeWithMarkup", {
  filter: (node) => node.nodeName === "CODE" && node.parentElement?.nodeName !== "PRE" &&
    (node.childElementCount > 0 || node.previousSibling?.nodeName === "CODE" || node.nextSibling?.nodeName === "CODE"),
  replacement: (_, node) => node instanceof HTMLElement ? node.outerHTML : "",
})
markdown.addRule("formula", {
  filter: (node) => node.hasAttribute("data-page-math"),
  replacement: (_, node) => node instanceof HTMLElement ? node.dataset.pageMath ?? "" : "",
})
markdown.addRule("taskCheckbox", {
  filter: (node) => node.nodeName === "INPUT" && node.getAttribute("type") === "checkbox",
  replacement: (_, node) => node instanceof HTMLInputElement && node.hasAttribute("checked") ? "[x] " : "[ ] ",
})
markdown.addRule("pageComment", {
  filter: (node) => node.hasAttribute("data-page-comment"),
  replacement: (_, node) => node instanceof HTMLElement ? node.outerHTML : "",
})
const emptyImageBlock = '<div data-page-image-block="" contenteditable="false">&#8203;</div>'
markdown.addRule("imageBlock", {
  filter: (node) => node.hasAttribute("data-page-image-block"),
  replacement: () => "\n\n" + emptyImageBlock + "\n\n",
})
markdown.addRule("pendingGeneration", {
  filter: (node) => node.hasAttribute("data-page-generate-anchor"),
  replacement: () => "",
})
markdown.addRule("pageReference", {
  filter: (node) => node.hasAttribute("data-page-reference") || node.hasAttribute("data-page-chat") ||
    node.hasAttribute("data-page-prompt") || node.hasAttribute("data-page-agent-instructions") ||
    node.hasAttribute("data-page-library-image") || node.hasAttribute("data-page-library-media"),
  replacement: (_, node) => {
    if (!(node instanceof HTMLElement)) return ""
    const reference = node.cloneNode(true) as HTMLElement
    if (reference.matches("[data-page-library-image], [data-page-library-media]")) reference.removeAttribute("src")
    return reference.outerHTML
  },
})
markdown.addRule("table", {
  filter: "table",
  replacement: (_, node) => {
    if (!(node instanceof HTMLTableElement) || !node.rows.length) return ""
    const active = node.querySelectorAll("[data-active-table-cell]")
    const clean = active.length ? node.cloneNode(true) as HTMLTableElement : node
    if (active.length) clean.querySelectorAll("[data-active-table-cell]").forEach((cell) => cell.removeAttribute("data-active-table-cell"))
    const header = Array.from(node.rows[0].cells)
    if (
      node.getAttributeNames().some(isLibraryTableMetadata) ||
      header.some((cell) => cell.tagName !== "TH") ||
      node.querySelector("[rowspan], [colspan], [data-page-comment], table") ||
      Array.from(node.rows).slice(1).some((row) => Array.from(row.cells).some((cell) => cell.tagName === "TH"))
    ) {
      return `\n\n${clean.outerHTML}\n\n`
    }
    const row = (cells: string[]) => `| ${cells.join(" | ")} |`
    const separator = row(header.map((cell) => {
      const align = cell.getAttribute("align") ?? cell.style.textAlign
      if (align === "center") return ":---:"
      if (align === "right") return "---:"
      return align === "left" ? ":---" : "---"
    }))
    const rows = Array.from(node.rows, (line) => row(Array.from({ length: header.length }, (_, column) => {
      const html = line.cells.item(column)?.innerHTML ?? ""
      return markdown.turndown(html).replaceAll(/(?<!\\)\|/g, "\\|").replaceAll(/\s*\n\s*/g, "<br>")
    })))
    return `\n\n${[rows[0], separator, ...rows.slice(1)].join("\n")}\n\n`
  },
})

const blockFormats = [
  { label: "libraryHeading", command: "formatBlock", value: "h2", icon: "heading" },
  { label: "libraryList", command: "insertUnorderedList", icon: "list" },
  { label: "libraryQuote", command: "formatBlock", value: "blockquote", icon: "quote" },
  { label: "libraryCode", command: "formatBlock", value: "pre", icon: "code-xml" },
] as const
const blockShortcuts = { orderedList: "4", bulletList: "5", taskList: "6" } as const
const commentBlock = "p, div, h1, h2, h3, h4, h5, h6, li, blockquote, pre, th, td"
const inlineFormats = [
  { label: "libraryBold", command: "bold", selector: "strong, b" },
  { label: "libraryItalic", command: "italic", selector: "em, i" },
  { label: "libraryUnderline", command: "underline", selector: "u" },
  { label: "libraryStrike", command: "strikeThrough", selector: "s, del, strike" },
] as const
type InlineCommand = (typeof inlineFormats)[number]["command"] | "code"
type TextSelection = { node: Text; start: number; end: number }
type MediaKind = "image" | "video" | "audio"
type ResourceInput = "" | MediaKind | "link" | "attachment" | "subpage" | "prompt" | "task" | "instructions" | "revise"
type GenerateKind = "generate" | "visualization"
type ProposalAction = "generate" | "revise"
type PageProposal = { text: string; error?: string } & (
  { action: "generate" } | { action: "visualization" } | { action: "revise"; y: number; original: string; basis: string }
)
export type PageProposalRequest = {
  action: ProposalAction
  text: string
  title: string
  selection?: string
  context?: string
  guidance?: string
  model?: ModelKey
}
const itemID = /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}$/

const table = "<table><thead><tr><th><br></th><th><br></th><th><br></th></tr></thead><tbody>" +
  "<tr><td><br></td><td><br></td><td><br></td></tr>".repeat(2) + "</tbody></table><p><br></p>"

export default function LibraryEditor(props: {
  value: Workbench.Save
  disabled: boolean
  onChange: (value: Partial<Workbench.Save>) => void
  onSave: () => Promise<Workbench.Item | undefined>
  updatedAt?: number
  toolbar?: HTMLElement
  primary?: boolean
  descriptionVisible: boolean
  location: string
  onLocation: () => void
  onOpenReference: (id: string, kind: LibraryReference["kind"]) => void
  onOpenChat: (id: string) => void
  onAttach: (file: File, signal?: AbortSignal) => Promise<LibraryReference | undefined>
  onCreateSubpage: (title: string) => Promise<LibraryReference | undefined>
  onLoadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>
  onAsk: (text: string) => Promise<boolean>
  onPropose: (request: PageProposalRequest, signal: AbortSignal) => Promise<string>
}) {
  const models = useModels()
  const t = useWorkbenchText()
  const server = useServerSDK()
  const platform = usePlatform()
  const [query] = useSearchParams<{ workbenchTable?: string }>()
  const [state, set] = createStore({
    inserting: false, address: "", resource: "" as ResourceInput, resourcePending: false, resourceError: "", selectedText: "",
    blockMenu: false,
    tableMenu: undefined as LibraryTableMenuKind | undefined,
    table: undefined as { element: HTMLTableElement; cell?: HTMLTableCellElement; columns: number[]; focused: boolean } | undefined,
    tableVersion: 0,
    selection: undefined as {
      block: LibraryPageBlockStyle; commentable: boolean; formats: InlineCommand[]
    } | undefined,
    comment: undefined as { range?: Range; mark?: HTMLElement; text: string } | undefined,
    mention: undefined as { text?: string; kind?: LibraryPageReference["kind"]; position?: LibraryInlineMenuPosition } | undefined,
    slash: undefined as { position?: LibraryInlineMenuPosition } | undefined,
    proposal: undefined as PageProposal | undefined,
    proposalModel: undefined as ModelKey | undefined,
    generation: undefined as { kind: GenerateKind; anchor: HTMLElement; prompt: string; pending: boolean; error: string } | undefined,
    imageBlocks: [] as HTMLElement[],
    blockHandle: undefined as { element: HTMLElement; x: number; y: number } | undefined,
    blockOptions: false,
    blockDrop: undefined as { target: HTMLElement; before: boolean; y: number } | undefined,
  })
  let editor: HTMLDivElement | undefined
  let editorViewport: HTMLDivElement | undefined
  let documentPage: HTMLElement | undefined
  let shown: string | undefined
  let selection: Range | undefined
  let formatBar: HTMLDivElement | undefined
  let selectionDismissed = false
  let followedTable: HTMLTableElement | undefined
  let tableFocusFrame = 0
  let mentionRange: StaticRange | undefined
  let mentionOffset = 0
  let mentionNavigate: ((key: LibraryPickerKey) => boolean) | undefined
  let slashRange: Range | undefined
  let slashNavigate: ((key: string) => boolean) | undefined
  let proposalRange: Range | undefined
  let proposalRequest: AbortController | undefined
  let generationRequest: AbortController | undefined
  const proposalModel = () => state.proposalModel ? models.find(state.proposalModel) : undefined
  const modelPicker = {
    list: models.list,
    visible: models.visible,
    current: proposalModel,
    async set(model: ModelKey | undefined) {
      set({ proposalModel: model, resourceError: "" })
      if (state.generation) set("generation", "error", "")
    },
  }
  const ProposalModelPicker = (props: { disabled: boolean }) => (
    <ModelSelectorPopoverV2 model={modelPicker} triggerAs="button" triggerProps={{
      class: "wb-page-model-picker",
      type: "button",
      disabled: props.disabled,
      "aria-label": t("librarySelectModel"),
    }}>
      <span>{proposalModel()?.name ?? state.proposalModel?.modelID ?? t("libraryDefaultModel")}</span>
      <Icon name="chevron-down" size="small" />
    </ModelSelectorPopoverV2>
  )
  let focusGenerationAfterMenu = false
  let blockDrag: { element: HTMLElement; x: number; y: number; moved: boolean } | undefined
  let skipBlockClick = false
  let blockMenu: HTMLDivElement | undefined
  const assetRequest = new AbortController()
  const assetURLs = new Map<string, Promise<string | undefined>>()
  const objectURLs: string[] = []

  let imageTarget: HTMLElement | undefined
  const syncImageBlocks = () => {
    const blocks = Array.from(editor?.querySelectorAll<HTMLElement>("[data-page-image-block]") ?? [])
    if (blocks.length === state.imageBlocks.length && blocks.every((block, index) => state.imageBlocks[index] === block)) return
    set("imageBlocks", blocks)
  }
  const loadPageAssets = () => editor?.querySelectorAll<HTMLImageElement | HTMLMediaElement>(
    "img[data-page-library-image], video[data-page-library-media], audio[data-page-library-media]",
  ).forEach((element) => {
    const id = element.dataset.pageLibraryImage ?? element.dataset.pageLibraryMedia
    if (!id || !itemID.test(id) || element.getAttribute("src")) return
    if (!assetURLs.has(id)) assetURLs.set(id, props.onLoadAsset(id, assetRequest.signal).then(async (blob) => {
      if (!blob || assetRequest.signal.aborted) return
      if (blob.type.startsWith("image/")) return `data:${blob.type};base64,${await readLibraryUploadBytes(blob)}`
      const url = URL.createObjectURL(blob)
      objectURLs.push(url)
      return url
    }).catch(() => undefined))
    void assetURLs.get(id)?.then((url) => {
      if (url && element.isConnected && !assetRequest.signal.aborted) element.src = url
    })
  })

  const chooseTable = (target?: Element | null, focused = false, end?: Element | null) => {
    if (state.tableMenu) return
    const element = target?.closest("table")
    if (!element || !editor?.contains(element)) return set("table", undefined)
    if (!focused && state.table?.element === element && state.table.focused) return
    const cell = target?.closest<HTMLTableCellElement>("th, td") ?? undefined
    const other = end?.closest<HTMLTableCellElement>("th, td")
    const last = other?.closest("table") === element ? other.cellIndex : cell?.cellIndex
    const first = cell?.cellIndex
    const columns = first === undefined || last === undefined ? [] :
      Array.from({ length: Math.abs(first - last) + 1 }, (_, offset) => Math.min(first, last) + offset)
    if (state.table?.element === element && state.table.cell === cell && state.table.focused === focused &&
      state.table.columns.length === columns.length && state.table.columns.every((column, i) => column === columns[i])) return
    set("table", { element, cell, columns, focused })
  }

  createEffect(() => {
    const active = state.table
    if (!active?.focused || !active.cell) return
    const row = active.cell.parentElement
    if (!(row instanceof HTMLTableRowElement)) return
    const cells = active.columns.map((column) => row.cells.item(column)).filter((cell): cell is HTMLTableCellElement => !!cell)
    cells.forEach((cell) => cell.setAttribute("data-active-table-cell", ""))
    onCleanup(() => cells.forEach((cell) => cell.removeAttribute("data-active-table-cell")))
  })

  const ownsSelection = (target: EventTarget | null) =>
    target instanceof Element && (editor?.contains(target) ||
      (documentPage?.contains(target) && !!target.closest("[data-page-selection-tools]")))
  const closeMention = () => {
    mentionRange = undefined
    set("mention", undefined)
  }
  const closeSlash = () => {
    slashRange = undefined
    set("slash", undefined)
  }
  const positionInlineMenu = (range: Range, size: { width: number; height: number }, pin = false) => {
    if (!editor?.contains(range.endContainer) || !documentPage || !editorViewport) return
    const tip = range.cloneRange()
    tip.collapse(false)
    const parent = tip.startContainer instanceof Element ? tip.startContainer : tip.startContainer.parentElement
    const fallback = parent?.getBoundingClientRect() ?? editor.getBoundingClientRect()
    const lineHeight = parent ? Number.parseFloat(getComputedStyle(parent).lineHeight) : 0
    const caret = tip.getClientRects()[0] ?? {
      left: fallback.left, right: fallback.left, top: fallback.top,
      bottom: Math.min(fallback.bottom, fallback.top + (lineHeight || 24)),
    }
    const bounds = editorViewport.getBoundingClientRect()
    const left = bounds.left + editorViewport.clientLeft
    const top = bounds.top + editorViewport.clientTop
    return libraryInlineMenuPosition(caret, documentPage.getBoundingClientRect(), {
      left: Math.max(0, left), right: Math.min(window.innerWidth, left + editorViewport.clientWidth),
      top: Math.max(0, top), bottom: Math.min(window.innerHeight, top + editorViewport.clientHeight),
    }, size, pin)
  }
  const slashMenuSize = { width: 350, height: 386 }
  const mentionMenuSize = { width: 340, height: 318 }
  const openSlash = (range: Range) => {
    slashRange = range.cloneRange()
    const position = positionInlineMenu(range, slashMenuSize)
    set({ slash: { position }, blockHandle: undefined })
  }
  const updateSlash = (inserted: string) => {
    const active = window.getSelection()
    const node = active?.anchorNode
    if (!inserted.endsWith("/") || !editor || props.disabled || !active?.isCollapsed || !(node instanceof Text) || !editor.contains(node))
      return closeSlash()
    const offset = active.anchorOffset
    if (node.data[offset - 1] !== "/") return closeSlash()
    const block = node.parentElement?.closest(commentBlock)
    if (block && block !== editor && editor.contains(block)) {
      const preceding = document.createRange()
      preceding.selectNodeContents(block)
      preceding.setEnd(node, offset - 1)
      if (preceding.toString().trim()) return closeSlash()
    }
    if ((!block || block === editor) && node.data.slice(0, offset - 1).trim()) return closeSlash()
    const range = document.createRange()
    range.setStart(node, offset - 1)
    range.setEnd(node, offset)
    openSlash(range)
  }
  const positionMention = (range: Range, input: { text?: string; kind?: LibraryPageReference["kind"] }) => {
    if (!editor) return
    mentionRange = new StaticRange({
      startContainer: range.startContainer, startOffset: range.startOffset,
      endContainer: range.endContainer, endOffset: range.endOffset,
    })
    if (input.text !== undefined) {
      const preceding = document.createRange()
      preceding.selectNodeContents(editor)
      preceding.setEnd(range.startContainer, range.startOffset)
      mentionOffset = preceding.toString().length
    }
    set("mention", {
      text: input.text, kind: input.kind, position: positionInlineMenu(range, mentionMenuSize, input.text === undefined),
    })
  }
  const updateMention = (inserted: string) => {
    const active = window.getSelection()
    const node = active?.anchorNode
    if (!editor || !documentPage || props.disabled || !active || !(node instanceof Text) ||
      !active.isCollapsed || !editor.contains(node))
      return closeMention()
    const offset = active.anchorOffset
    const left = node.data.slice(0, offset)
    const match = /(?:^|[\s(（,，])@([^\s@]{0,120})$/.exec(left)
    if (!match) return closeMention()
    const start = offset - match[1].length - 1
    const sameToken = state.mention?.text !== undefined &&
      mentionRange?.startContainer === node && mentionRange.startOffset === start
    const newToken = inserted[inserted.length - (offset - start)] === "@"
    if (!sameToken && !newToken) return closeMention()
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, offset)
    positionMention(range, { text: match[1] })
  }
  const referencePosition = () => {
    if (!editor) return
    const typing = state.mention?.text === undefined ? undefined : `@${state.mention.text}`
    if (mentionRange && editor.contains(mentionRange.startContainer) && editor.contains(mentionRange.endContainer)) {
      const startLength = mentionRange.startContainer instanceof Text ? mentionRange.startContainer.length : mentionRange.startContainer.childNodes.length
      const endLength = mentionRange.endContainer instanceof Text ? mentionRange.endContainer.length : mentionRange.endContainer.childNodes.length
      if (mentionRange.startOffset <= startLength && mentionRange.endOffset <= endLength) {
        const restored = document.createRange()
        restored.setStart(mentionRange.startContainer, mentionRange.startOffset)
        restored.setEnd(mentionRange.endContainer, mentionRange.endOffset)
        if (typing === undefined || restored.toString() === typing) return restored
      }
    }
    if (typing === undefined) return
    const text = editor.textContent ?? ""
    const start = text.slice(mentionOffset, mentionOffset + typing.length) === typing ? mentionOffset : text.indexOf(typing)
    if (start < 0 || (start !== mentionOffset && text.lastIndexOf(typing) !== start)) return
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let offset = 0
    let started = false
    for (let node = walker.nextNode(); node instanceof Text; node = walker.nextNode()) {
      const end = offset + node.length
      if (!started && start < end) {
        range.setStart(node, start - offset)
        started = true
      }
      if (started && start + typing.length <= end) {
        range.setEnd(node, start + typing.length - offset)
        return range
      }
      offset = end
    }
  }
  const dismissSelection = (event: PointerEvent) => {
    cancelAnimationFrame(tableFocusFrame)
    if (state.slash && !(event.target instanceof Element && event.target.closest(".wb-page-slash-menu"))) closeSlash()
    if (state.mention && !(event.target instanceof Element && event.target.closest(".wb-page-mention"))) closeMention()
    if (state.blockOptions && !(event.target instanceof Element && event.target.closest(".wb-page-block-handle, .wb-page-move-menu")))
      set("blockOptions", false)
    if (ownsSelection(event.target)) {
      selectionDismissed = false
      return
    }
    if (!state.selection || state.blockMenu) return
    selectionDismissed = true
    set("selection", undefined)
  }
  const positionFormatBar = () => {
    if (!formatBar?.isConnected || !editorViewport || !documentPage || !selection || state.blockMenu) return
    const page = documentPage.getBoundingClientRect()
    const view = editorViewport.getBoundingClientRect()
    const position = libraryFormatPosition(Array.from(selection.getClientRects()), {
      left: Math.max(0, page.left, view.left),
      right: Math.min(window.innerWidth, page.right, view.left + editorViewport.clientWidth),
      top: Math.max(0, view.top),
      bottom: Math.min(window.innerHeight, view.top + editorViewport.clientHeight),
    }, formatBar.getBoundingClientRect())
    formatBar.style.visibility = position ? "visible" : "hidden"
    if (!position) return
    formatBar.style.left = `${position.x - page.left}px`
    formatBar.style.top = `${position.y - page.top}px`
  }
  const rememberSelection = () => {
    if (state.blockMenu || state.tableMenu || state.comment || state.inserting || state.slash) return
    const active = window.getSelection()
    if (!active?.rangeCount || !editor) return set("selection", undefined)
    const range = active.getRangeAt(0)
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) {
      if (!state.tableMenu) set("selection", undefined)
      return
    }
    if (selectionDismissed && selection?.startContainer === range.startContainer &&
      selection.endContainer === range.endContainer && selection.startOffset === range.startOffset &&
      selection.endOffset === range.endOffset) return
    selectionDismissed = false
    selection = range.cloneRange()
    const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
    const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
    chooseTable(start, true, end)
    if (range.collapsed || !documentPage) return set("selection", undefined)
    set("selection", {
      block: libraryPageBlockStyle(start ?? null),
      commentable: !!range.toString().trim() && start?.closest(commentBlock) === end?.closest(commentBlock),
      formats: activeInlineFormats(editor, selectedText(range)),
    })
    positionFormatBar()
  }
  onMount(() => {
    document.addEventListener("selectionchange", rememberSelection)
    document.addEventListener("pointerdown", dismissSelection, true)
    let menuFrame = 0
    const resizeMenu = () => {
      if ((!state.selection && !state.slash && !state.mention) || menuFrame) return
      menuFrame = requestAnimationFrame(() => {
        menuFrame = 0
        if (state.selection) positionFormatBar()
        if (state.slash && slashRange) set("slash", "position", positionInlineMenu(slashRange, slashMenuSize))
        const reference = state.mention && referencePosition()
        if (state.mention) set("mention", "position", reference
          ? positionInlineMenu(reference, mentionMenuSize, state.mention.text === undefined) : undefined)
      })
    }
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Element) || (editorViewport && (event.target.contains(editorViewport) || editorViewport.contains(event.target)))) resizeMenu()
    }
    const observer = new ResizeObserver(resizeMenu)
    if (editorViewport) observer.observe(editorViewport)
    if (documentPage) observer.observe(documentPage)
    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", resizeMenu)
    onCleanup(() => {
      observer.disconnect()
      cancelAnimationFrame(menuFrame)
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", resizeMenu)
    })
  })
  onCleanup(() => {
    document.removeEventListener("selectionchange", rememberSelection)
    document.removeEventListener("pointerdown", dismissSelection, true)
    cancelAnimationFrame(tableFocusFrame)
    proposalRequest?.abort()
    generationRequest?.abort()
    assetRequest.abort()
    objectURLs.forEach((url) => URL.revokeObjectURL(url))
  })

  createEffect(() => {
    const page = props.value.data
    if (!editor || page.kind !== "page" || page.content === shown) return
    if (state.generation) closeGeneration(false)
    shown = page.content
    selection = undefined
    selectionDismissed = false
    closeMention()
    closeSlash()
    set({ selection: undefined, table: undefined, tableMenu: undefined, blockHandle: undefined, blockDrop: undefined })
    editor.innerHTML = sanitizeMarkdown(renderEditableMarkdown(page.content))
    syncImageBlocks()
    editor.querySelectorAll("table").forEach(restoreLibraryTableColumnWidths)
    editor.querySelectorAll<HTMLElement>("[data-page-reference], [data-page-chat], [data-page-prompt], [data-page-library-image], [data-page-library-media]")
      .forEach((element) => { element.contentEditable = "false" })
    loadPageAssets()
  })
  createEffect(() => {
    props.value.data
    const anchor = props.primary === false ? undefined : query.workbenchTable
    if (!anchor || !isLibraryTableAnchor(anchor)) {
      followedTable = undefined
      return
    }
    const match = editor?.querySelector<HTMLTableElement>(`table[data-page-table-id="${anchor}"]`)
    if (!match || followedTable === match) return
    followedTable = match
    requestAnimationFrame(() => {
      if (!match.isConnected) return
      match.scrollIntoView({ block: "center", inline: "nearest" })
      chooseTable(match)
    })
  })
  createEffect(() => {
    const disabled = props.disabled
    props.value.data
    editor?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((input) => { input.disabled = disabled })
  })

  const change = () => {
    if (!editor || props.disabled) return
    if (state.generation && !editor.contains(state.generation.anchor)) closeGeneration(false)
    syncImageBlocks()
    const body = markdown.turndown(editor)
    if (shown === body) return
    shown = body
    props.onChange({ data: { kind: "page", content: body } })
  }

  const changeTable = () => {
    set("tableVersion", (version) => version + 1)
    change()
  }
  const refocusTable = (element: HTMLTableElement, row: number, column: number) => {
    if (props.disabled || !editor?.contains(element)) return
    const cell = element.rows.item(row)?.cells.item(column)
    if (!cell) return
    set({ tableMenu: undefined, selection: undefined })
    chooseTable(cell, true)
    changeTable()
    cancelAnimationFrame(tableFocusFrame)
    tableFocusFrame = requestAnimationFrame(() => {
      if (!cell.isConnected || state.table?.cell !== cell || state.tableMenu || !editor) return
      const range = document.createRange()
      range.selectNodeContents(cell)
      range.collapse(true)
      editor.focus({ preventScroll: true })
      const active = window.getSelection()
      active?.removeAllRanges()
      active?.addRange(range)
      rememberSelection()
    })
  }
  const insertAfter = (element: HTMLElement) => {
    if (props.disabled || !editor?.contains(element)) return
    const paragraph = document.createElement("p")
    paragraph.append(document.createElement("br"))
    element.after(paragraph)
    const caret = document.createRange()
    caret.setStart(paragraph, 0)
    caret.collapse(true)
    editor.focus()
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(caret)
    set({ table: undefined, tableMenu: undefined })
    change()
  }
  const pageBlock = (target: EventTarget | null) => {
    if (!editor || !(target instanceof HTMLElement) || target === editor || !editor.contains(target)) return
    let block = target
    while (block.parentElement && block.parentElement !== editor) block = block.parentElement
    return block
  }
  const showHandle = (block: HTMLElement) => {
    if (!documentPage || block === state.blockHandle?.element) return
    const bounds = block.getBoundingClientRect()
    const frame = documentPage.getBoundingClientRect()
    set("blockHandle", { element: block, x: bounds.left - frame.left, y: bounds.top - frame.top })
  }
  const sectionBlocks = (block: HTMLElement) => {
    const nodes = [block]
    if (!/^H[1-6]$/.test(block.tagName)) return nodes
    for (let next = block.nextElementSibling; next instanceof HTMLElement; next = next.nextElementSibling) {
      if (/^H[1-6]$/.test(next.tagName) && next.tagName <= block.tagName) break
      nodes.push(next)
    }
    return nodes
  }
  const moveBlock = (block: HTMLElement, target: HTMLElement, before: boolean) => {
    if (props.disabled || !editor || block.parentElement !== editor || target.parentElement !== editor) return
    const nodes = sectionBlocks(block)
    if (nodes.includes(target)) return
    const anchor = before ? target : target.nextSibling
    if (anchor && nodes.some((node) => node === anchor)) return
    nodes.forEach((node) => editor?.insertBefore(node, anchor))
    set({ blockHandle: undefined, blockOptions: false, blockDrop: undefined, table: undefined, selection: undefined })
    change()
  }
  const moveByOne = (block: HTMLElement, direction: -1 | 1) => {
    const neighbor = direction === -1 ? block.previousElementSibling : sectionBlocks(block).at(-1)?.nextElementSibling
    if (neighbor instanceof HTMLElement) moveBlock(block, neighbor, direction === -1)
  }
  const deleteTable = (element: HTMLTableElement) => {
    if (props.disabled || !editor?.contains(element)) return
    const target = document.createRange()
    target.selectNode(element)
    editor.focus()
    const active = window.getSelection()
    active?.removeAllRanges()
    active?.addRange(target)
    if (!document.execCommand("delete")) element.remove()
    set({ table: undefined, tableMenu: undefined })
    change()
  }
  const restoreSelection = () => {
    if (!editor || props.disabled) return false
    editor.focus({ preventScroll: true })
    const active = window.getSelection()
    if (active && selection && editor.contains(selection.commonAncestorContainer)) {
      active.removeAllRanges()
      active.addRange(selection)
    }
    return true
  }
  const format = (command: string, value?: string) => {
    if (!restoreSelection()) return
    document.execCommand(command, false, value)
    rememberSelection()
    change()
  }
  const formatBlockStyle = (style: LibraryPageBlockStyle) => {
    if (!editor || !restoreSelection()) return
    set("blockMenu", false)
    if (applyLibraryPageBlockStyle(editor, style)) change()
    rememberSelection()
  }
  const selectedComment = () => {
    if (!selection || !state.selection?.commentable) return
    const start = selection.startContainer instanceof Element ? selection.startContainer : selection.startContainer.parentElement
    const mark = start?.closest<HTMLElement>("[data-page-comment]")
    set("comment", mark ? { mark, text: mark.dataset.pageComment ?? "" } : { range: selection.cloneRange(), text: "" })
  }
  const saveComment = () => {
    const comment = state.comment
    const text = comment?.text.trim()
    if (props.disabled || !comment || !editor) return
    if (comment.mark && editor.contains(comment.mark)) {
      if (text) comment.mark.dataset.pageComment = text
      if (!text) comment.mark.replaceWith(...comment.mark.childNodes)
    }
    if (!comment.mark && text && comment.range && editor.contains(comment.range.commonAncestorContainer)) {
      const mark = document.createElement("span")
      mark.dataset.pageComment = text
      mark.append(comment.range.cloneContents())
      selection = comment.range
      format("insertHTML", mark.outerHTML)
    }
    set({ comment: undefined, selection: undefined })
    change()
    void props.onSave()
  }
  const closeGeneration = (focus: boolean) => {
    if (focus && state.generation?.pending && !generationRequest) return
    const anchor = state.generation?.anchor
    generationRequest?.abort()
    generationRequest = undefined
    if (focus && editor && anchor?.parentElement === editor) {
      selection = document.createRange()
      selection.setStartBefore(anchor)
      selection.collapse(true)
    }
    if (state.proposal?.action !== "revise") set("proposal", undefined)
    set("generation", undefined)
    anchor?.remove()
    if (focus) restoreSelection()
  }
  const openGeneration = (kind: GenerateKind, position?: Range) => {
    if (!editor || props.disabled) return
    focusGenerationAfterMenu = !position
    if (state.generation?.kind === kind) {
      state.generation.anchor.querySelector("textarea")?.focus({ preventScroll: true })
      return
    }
    if (state.generation?.pending && !generationRequest) return
    if (state.generation) closeGeneration(false)
    if (!position) rememberSelection()
    const cursor = position ?? selection
    const range = cursor && editor.contains(cursor.startContainer) ? cursor : undefined
    const point = range?.startContainer
    const block = pageBlock(point instanceof HTMLElement ? point : point?.parentElement ?? null)
    const empty = block?.matches("p:empty, div:empty") ||
      (block?.matches("p, div") && block.childNodes.length === 1 && block.firstChild?.nodeName === "BR")
    const successor = block ? empty ? block : block.nextSibling :
      point === editor && range ? editor.childNodes.item(range.startOffset) : null
    const anchor = document.createElement("div")
    anchor.className = "wb-page-generate-anchor"
    anchor.dataset.pageGenerateAnchor = ""
    anchor.contentEditable = "false"
    editor.insertBefore(anchor, successor)
    set({ generation: { kind, anchor, prompt: "", pending: false, error: "" }, proposal: undefined, selection: undefined, blockHandle: undefined })
    requestAnimationFrame(() => anchor.querySelector("textarea")?.focus({ preventScroll: true }))
  }
  const insertImageBlock = () => {
    if (!editor || props.disabled) return
    const cursor = selection
    const point = cursor?.endContainer
    const block = pageBlock(point instanceof Element ? point : point?.parentElement ?? null)
    const placeholder = document.createElement("div")
    placeholder.dataset.pageImageBlock = ""
    placeholder.contentEditable = "false"
    placeholder.textContent = "\u200b"
    const sibling = block ? block.nextSibling : point === editor && cursor ? editor.childNodes.item(cursor.endOffset) : null
    editor.insertBefore(placeholder, sibling)
    change()
    queueMicrotask(() => placeholder.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true }))
  }
  const placeImage = (image: HTMLImageElement) => {
    const block = imageTarget
    imageTarget = undefined
    if (!block) return format("insertHTML", image.outerHTML)
    if (!editor?.contains(block)) return
    const paragraph = document.createElement("p")
    paragraph.append(image)
    block.replaceWith(paragraph)
    const range = document.createRange()
    range.setStartAfter(image)
    range.collapse(true)
    selection = range
    restoreSelection()
    change()
  }
  const addResource = (kind: Exclude<ResourceInput, "">) => {
    rememberSelection()
    if (kind === "revise") {
      if (state.generation) closeGeneration(false)
      proposalRange = selection?.cloneRange()
      set("proposal", undefined)
    }
    set({ address: "", resource: kind, resourceError: "", selectedText: kind === "revise" ? proposalRange?.toString() ?? "" : "" })
  }
  const chooseSlash = (command: LibrarySlashCommand) => {
    const range = slashRange
    closeSlash()
    if (!range || !editor?.contains(range.commonAncestorContainer) || range.toString() !== "/" || props.disabled) return
    selection = range
    if (!restoreSelection()) return
    if (!document.execCommand("delete")) {
      range.deleteContents()
      range.collapse(true)
      restoreSelection()
    }
    rememberSelection()
    change()
    const caret = selection ?? range
    if (command === "generate" || command === "visualization") {
      openGeneration(command, caret)
      return
    }
    if (command === "page") return addResource("subpage")
    if (command === "file") return addResource("attachment")
    if (command === "image") return insertImageBlock()
    if (command === "video" || command === "audio" || command === "instructions") return addResource(command)
    if (command === "reusablePrompt" || command === "task") return addResource(command === "reusablePrompt" ? "prompt" : "task")
    if (command === "linkPage" || command === "linkFile" || command === "linkChat")
      return pickReference(command === "linkPage" ? "page" : command === "linkFile" ? "file" : "chat")
    if (command === "divider") return format("insertHTML", "<hr><p><br></p>")
    if (command === "highlight") return highlight()
    formatBlockStyle(command === "h1" ? "heading1" : command === "h2" ? "heading2" :
      command === "h3" ? "heading3" : command === "code" ? "codeBlock" : command)
  }
  const insertReference = (item: LibraryPageReference, media?: MediaKind, position = selection) => {
    if (media) {
      const element = document.createElement(media === "image" ? "img" : media)
      if (element instanceof HTMLImageElement) {
        element.dataset.pageLibraryImage = item.id
        element.alt = item.title
      }
      if (element instanceof HTMLMediaElement) {
        element.dataset.pageLibraryMedia = item.id
        element.controls = true
        element.preload = "metadata"
        element.setAttribute("aria-label", item.title)
      }
      element.contentEditable = "false"
      selection = position
      if (element instanceof HTMLImageElement) placeImage(element)
      if (!(element instanceof HTMLImageElement)) format("insertHTML", element.outerHTML)
      loadPageAssets()
      return
    }
    const link = document.createElement("a")
    if (item.kind === "chat") {
      link.href = "#"
      link.dataset.pageChat = item.id
    }
    if (item.kind !== "chat") {
      link.href = `?activity=library&workbenchItem=${item.id}`
      link.dataset.pageReference = item.id
      link.dataset.pageReferenceKind = item.kind
    }
    link.contentEditable = "false"
    link.textContent = item.title
    insertReferenceLink(link, position)
  }
  const insertReferenceLink = (link: HTMLAnchorElement, position?: Range) => {
    if (!editor || props.disabled) return
    const range = position && editor.contains(position.commonAncestorContainer) ? position.cloneRange() : document.createRange()
    if (!editor.contains(range.commonAncestorContainer)) {
      range.selectNodeContents(editor)
      range.collapse(true)
    }
    const space = document.createTextNode("\u00a0")
    const fragment = document.createDocumentFragment()
    fragment.append(link, space)
    range.deleteContents()
    range.insertNode(fragment)
    range.setStartAfter(space)
    range.collapse(true)
    selection = range
    restoreSelection()
    change()
  }
  const pickReference = (kind?: LibraryPageReference["kind"]) => {
    if (document.activeElement === editor) rememberSelection()
    if (!editor) return
    const range = selection && editor.contains(selection.commonAncestorContainer) ? selection.cloneRange() : document.createRange()
    if (!editor.contains(range.commonAncestorContainer)) range.selectNodeContents(editor)
    range.collapse(false)
    positionMention(range, { kind })
  }
  const attachFile = async (file: File, media?: MediaKind) => {
    if (state.resourcePending || props.disabled) return
    if (media && media !== "image" && !previewMediaMime(file.name)?.startsWith(`${media}/`))
      return set("resourceError", t("libraryMediaUnsupported"))
    set({ resourcePending: true, resourceError: "" })
    try {
      const item = await props.onAttach(file)
      if (!item) return set("resourceError", t("libraryResourceFailed"))
      if (!editor?.isConnected) return
      set("resource", "")
      insertReference(item, media)
    } catch (error) {
      set("resourceError", error instanceof Error ? error.message : t("libraryResourceFailed"))
    } finally {
      set("resourcePending", false)
    }
  }
  const requestProposal = (action: ProposalAction, text: string, range: Range, signal: AbortSignal, original?: string) => {
    if (!editor) return Promise.reject(new Error(t("libraryProposalStale")))
    const before = document.createRange()
    before.selectNodeContents(editor)
    before.setEnd(range.startContainer, range.startOffset)
    const after = document.createRange()
    after.selectNodeContents(editor)
    after.setStart(range.endContainer, range.endOffset)
    const context = [before.toString().slice(-1400), after.toString().slice(0, 1400)].filter(Boolean).join("\n\n")
    const guidance = Array.from(editor.querySelectorAll("[data-page-agent-instructions]"))
      .map((block) => block.textContent).filter(Boolean).join("\n\n").slice(0, 3000)
    return props.onPropose({ action, text, title: props.value.title, selection: original, context, guidance, model: state.proposalModel }, signal)
  }
  const submitGeneration = async () => {
    const generation = state.generation
    const text = generation?.prompt.trim()
    if (!generation || !text || generation.pending || props.disabled || !editor?.contains(generation.anchor)) return
    const range = document.createRange()
    range.selectNode(generation.anchor)
    const request = new AbortController()
    generationRequest = request
    const active = () => generationRequest === request && !request.signal.aborted && editor?.contains(generation.anchor)
    set("generation", { pending: true, error: "" })
    try {
      const response = await requestProposal("generate", generation.kind === "visualization" ? pageVisualizationRequest(text) : text,
        range, request.signal)
      if (!active()) return
      const draft = generation.kind === "visualization" ? pageVisualizationHtml(response) : response
      if (!draft) return set("generation", "error", t("libraryVisualizationInvalid"))
      set("proposal", { action: generation.kind, text: draft })
    } catch (error) {
      if (active()) set("generation", "error", error instanceof Error ? error.message : t("libraryResourceFailed"))
    } finally {
      if (active()) set("generation", "pending", false)
      if (generationRequest === request) generationRequest = undefined
    }
  }
  const applyVisualization = async (response: string) => {
    const generation = state.generation
    if (!generation || generation.pending || generation.anchor.parentElement !== editor) return
    const html = pageVisualizationHtml(response)
    if (!html) return set("proposal", "error", t("libraryVisualizationInvalid"))
    set("generation", "pending", true)
    try {
      const item = await props.onAttach(new File([html], t("libraryVisualizationFile"), { type: "text/html" }), assetRequest.signal)
      if (!editor?.isConnected || !editor.contains(generation.anchor)) return
      if (!item) return set("proposal", "error", t("libraryResourceFailed"))
      const paragraph = document.createElement("p")
      generation.anchor.replaceWith(paragraph)
      closeGeneration(false)
      const range = document.createRange()
      range.selectNodeContents(paragraph)
      insertReference(item, undefined, range)
      if (await props.onSave() && editor?.isConnected && !editor.closest("[hidden]")) props.onOpenReference(item.id, item.kind)
    } catch (error) {
      if (state.proposal?.action === "visualization")
        set("proposal", "error", error instanceof Error ? error.message : t("libraryResourceFailed"))
    } finally {
      if (state.generation?.anchor === generation.anchor) set("generation", "pending", false)
    }
  }
  const proposeRevision = async (text: string) => {
    if (!editor || !documentPage || !proposalRange || !editor.contains(proposalRange.commonAncestorContainer))
      return set("resourceError", t("libraryProposalStale"))
    const range = proposalRange
    const original = range.toString()
    if (!original.trim()) return set("resourceError", t("libraryProposalStale"))
    if (original.length > 12000) return set("resourceError", t("libraryProposalSelectionTooLong"))
    const basis = markdown.turndown(editor)
    const request = new AbortController()
    proposalRequest = request
    try {
      const draft = await requestProposal("revise", text, range, request.signal, original)
      if (request.signal.aborted || !editor.isConnected) return
      const page = documentPage.getBoundingClientRect()
      const at = range.getBoundingClientRect().bottom || editor.getBoundingClientRect().top
      set({ resource: "", selection: undefined, proposal: { action: "revise", text: draft, y: at - page.top + 8, original, basis } })
    } finally {
      if (proposalRequest === request) proposalRequest = undefined
    }
  }
  const applyProposal = () => {
    const proposal = state.proposal
    if (!editor || !proposal?.text.trim() || props.disabled) return
    if (proposal.action === "visualization") return void applyVisualization(proposal.text)
    if (proposal.action === "generate") {
      const anchor = state.generation?.anchor
      if (!anchor || anchor.parentElement !== editor) return set("proposal", "error", t("libraryProposalStale"))
      const fragment = document.createElement("template")
      fragment.innerHTML = sanitizeMarkdown(renderEditableMarkdown(proposal.text))
      fragment.content.querySelectorAll("img, video, audio, iframe, object, embed, style").forEach((media) => media.remove())
      fragment.content.querySelectorAll("*").forEach((element) => element.getAttributeNames().forEach((name) => {
        if (name.startsWith("data-page-")) element.removeAttribute(name)
      }))
      const last = fragment.content.lastChild
      if (!last || (!fragment.content.textContent?.trim() && !fragment.content.querySelector("hr, table")))
        return set("proposal", "error", t("libraryGenerationEmpty"))
      // Insert through the editor so the generated blocks participate in native undo.
      const paragraph = document.createElement("p")
      paragraph.append(document.createElement("br"))
      anchor.replaceWith(paragraph)
      closeGeneration(false)
      selection = document.createRange()
      selection.setStart(paragraph, 0)
      selection.collapse(true)
      restoreSelection()
      if (!document.execCommand("insertHTML", false, fragment.innerHTML)) {
        paragraph.replaceWith(fragment.content)
        selection.setStartAfter(last)
        selection.collapse(true)
        restoreSelection()
      }
      change()
      void props.onSave()
      return
    }
    const range = proposalRange
    if (!range || !editor.contains(range.commonAncestorContainer) || markdown.turndown(editor) !== proposal.basis ||
      range.toString() !== proposal.original)
      return set("proposal", "error", t("libraryProposalStale"))
    selection = range
    format("insertText", proposal.text)
    set("proposal", undefined)
    proposalRange = undefined
    void props.onSave()
  }
  const submitResource = async () => {
    const resource = state.resource
    const text = state.address.trim()
    if (!text || props.disabled || state.resourcePending) return
    if (resource === "image" || resource === "link") {
      const address = safeAddress()
      if (!address) return
      if (resource === "image") {
        const image = document.createElement("img")
        image.src = address
        placeImage(image)
      }
      if (resource === "link" && selection?.collapsed) {
        const link = document.createElement("a")
        link.href = address
        link.textContent = address
        format("insertHTML", link.outerHTML)
      }
      if (resource === "link" && !selection?.collapsed) format("createLink", address)
      set("resource", "")
      return
    }
    if (resource === "prompt" || resource === "task") {
      const prompt = document.createElement("a")
      prompt.href = "#"
      prompt.dataset.pagePrompt = resource
      prompt.contentEditable = "false"
      prompt.textContent = text
      format("insertHTML", `<p>${prompt.outerHTML}</p><p><br></p>`)
      set("resource", "")
      return
    }
    if (resource === "instructions") {
      const instructions = document.createElement("blockquote")
      instructions.dataset.pageAgentInstructions = ""
      instructions.textContent = text
      format("insertHTML", `${instructions.outerHTML}<p><br></p>`)
      set("resource", "")
      return
    }
    set({ resourcePending: true, resourceError: "" })
    try {
      if (resource === "subpage") {
        const item = await props.onCreateSubpage(text)
        if (!item) return set("resourceError", t("libraryResourceFailed"))
        if (!editor?.isConnected) return
        set("resource", "")
        insertReference(item)
      }
      if (resource === "revise") await proposeRevision(text)
    } catch (error) {
      set("resourceError", error instanceof Error ? error.message : t("libraryResourceFailed"))
    } finally {
      set("resourcePending", false)
    }
  }
  const inlineCode = () => {
    if (!editor || !selection || selection.collapsed || !restoreSelection()) return
    const parts = selectedText(selection)
    if (!parts.length || parts.some((part) => part.node.parentElement?.closest("pre, [contenteditable='false']"))) return
    const before = document.createRange()
    before.selectNodeContents(editor)
    before.setEnd(selection.startContainer, selection.startOffset)
    const start = before.toString().length
    const end = start + selection.toString().length
    const code = parts.map((part) => part.node.parentElement?.closest("code"))
    if (code.every(Boolean)) {
      const groups = new Map<Element, TextSelection[]>()
      parts.forEach((part, index) => {
        let wrapper = code[index]!
        for (let outer = wrapper.parentElement?.closest("code"); outer; outer = outer.parentElement?.closest("code")) wrapper = outer
        const group = groups.get(wrapper)
        if (group) group.push(part)
        else groups.set(wrapper, [part])
      })
      groups.forEach((group, wrapper) => removeSelectedCode(wrapper, group[0], group.at(-1)!))
    } else {
      parts.forEach((part, index) => {
        if (code[index]) return
        if (part.end < part.node.length) part.node.splitText(part.end)
        const text = part.start ? part.node.splitText(part.start) : part.node
        const wrapper = document.createElement("code")
        text.before(wrapper)
        wrapper.append(text)
      })
    }
    selectTextOffsets(editor, start, end)
    rememberSelection()
    change()
  }
  const highlight = () => {
    if (!selection || selection.collapsed) return
    const mark = document.createElement("mark")
    mark.append(selection.cloneContents())
    format("insertHTML", mark.outerHTML)
  }
  const safeAddress = () => {
    const address = state.address.trim()
    if (!URL.canParse(address)) return
    const url = new URL(address)
    if (url.protocol === "https:" || url.protocol === "http:") return url.href
  }

  const reviewProposal = (proposal: () => PageProposal, inline = false) => {
    const revision = () => {
      const draft = proposal()
      if (draft.action === "revise") return draft
    }
    return (
    <section class="wb-page-proposal" classList={{ "wb-page-proposal-inline": inline }} aria-label={t("libraryReviewProposal")}
      style={{ top: revision() ? `${revision()?.y}px` : undefined }}>
      <header>{t("libraryReviewProposal")}</header>
      <Show when={revision()?.original}>
        {(original) => <blockquote>{original()}</blockquote>}
      </Show>
      <textarea aria-label={t(proposal().action === "visualization" ? "libraryVisualizationCode" : "libraryProposedText")}
        value={proposal().text} maxlength={60000} readOnly={inline && !!state.generation?.pending}
        ref={(element) => { if (inline) queueMicrotask(() => element.isConnected && element.focus({ preventScroll: true })) }}
        onInput={(event) => {
          set("proposal", "text", event.currentTarget.value)
          if (inline) set("proposal", "error", undefined)
        }} />
      <Show when={proposal().error}><p role="alert" class="wb-library-error">{proposal().error}</p></Show>
      <footer>
        <button type="button" class="wb-secondary" disabled={inline && state.generation?.pending}
          onClick={() => inline ? closeGeneration(true) : set("proposal", undefined)}>{t("cancel")}</button>
        <button type="button" class="wb-secondary" disabled={inline && state.generation?.pending} onClick={() => {
          if (inline) return set("proposal", undefined)
          set({ resource: "revise", proposal: undefined })
        }}>{t("libraryRegenerate")}</button>
        <button type="button" class="wb-primary" disabled={props.disabled || !proposal().text.trim() || (inline && state.generation?.pending) ||
          (proposal().action === "revise" && !!proposal().error)}
          onClick={applyProposal}>{t("libraryApplyProposal")}</button>
      </footer>
    </section>
    )
  }

  const toolbar = () => (
      <div class="wb-inline-tools" role="group" aria-label={t("libraryPageTools")}>
        <MenuV2 placement="bottom-start" gutter={6}>
          <MenuV2.Trigger disabled={props.disabled} aria-label={t("libraryTextFormat")} title={t("libraryTextFormat")}
            onPointerDown={rememberSelection}><LibraryFormatIcon name="type" /></MenuV2.Trigger>
          <MenuV2.Portal>
            <MenuV2.Content class="web-file-actions-menu wb-library-menu">
              <MenuV2.Item onSelect={() => format("formatBlock", "h2")}><LibraryFormatIcon name="heading" />{t("libraryHeading")}</MenuV2.Item>
              <MenuV2.Separator />
              <For each={inlineFormats}>{(item) =>
                <MenuV2.Item onSelect={() => format(item.command)}>
                  <LibraryFormatIcon name={item.command} />{t(item.label)}
                </MenuV2.Item>}
              </For>
              <MenuV2.Item onSelect={() => addResource("link")}><InterfaceIcon name="link" />{t("libraryLink")}</MenuV2.Item>
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
        <button type="button" disabled={props.disabled} title={t("libraryImage")} aria-label={t("libraryImage")}
          onPointerDown={rememberSelection} onClick={insertImageBlock}><InterfaceIcon name="image" /></button>
        <button type="button" disabled={props.disabled} title={t("libraryTable")} aria-label={t("libraryTable")}
          onPointerDown={(event) => { rememberSelection(); event.preventDefault() }}
          onClick={() => format("insertHTML", table)}><InterfaceIcon name="table-2" /></button>
        <MenuV2 placement="bottom-start" gutter={6} open={state.inserting} onOpenChange={(open) => set("inserting", open)}>
          <MenuV2.Trigger disabled={props.disabled} aria-label={t("libraryInsert")} title={t("libraryInsert")}
            onPointerDown={rememberSelection}><InterfaceIcon name="plus" /></MenuV2.Trigger>
          <MenuV2.Portal>
            <MenuV2.Content class="web-file-actions-menu wb-library-menu" onCloseAutoFocus={(event) => {
              if (!focusGenerationAfterMenu) return
              event.preventDefault()
              focusGenerationAfterMenu = false
              requestAnimationFrame(() => state.generation?.anchor.querySelector("textarea")?.focus({ preventScroll: true }))
            }}>
              <For each={blockFormats}>{(item) =>
                <MenuV2.Item onSelect={() => format(item.command, "value" in item ? item.value : undefined)}>
                  {item.icon === "heading" || item.icon === "quote" ? <LibraryFormatIcon name={item.icon} /> : <InterfaceIcon name={item.icon} />}
                  {t(item.label)}
                </MenuV2.Item>}
              </For>
              <MenuV2.Item onSelect={() => format("insertHTML", '<ul><li><input type="checkbox"> <br></li></ul>')}><InterfaceIcon name="list-checks" />{t("libraryChecklist")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => format("insertHTML", "<hr><p><br></p>")}><InterfaceIcon name="minus" />{t("libraryDivider")}</MenuV2.Item>
              <MenuV2.Item onSelect={highlight}><InterfaceIcon name="pencil-line" />{t("libraryHighlight")}</MenuV2.Item>
              <MenuV2.Separator />
              <MenuV2.Item onSelect={() => openGeneration("generate")}><InterfaceIcon name="sparkles" />{t("libraryGenerate")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => openGeneration("visualization")}><InterfaceIcon name="chart-column" />{t("libraryVisualize")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => addResource("prompt")}><InterfaceIcon name="square-terminal" />{t("libraryReusablePrompt")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => addResource("task")}><InterfaceIcon name="list-todo" />{t("libraryTaskBlock")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => addResource("instructions")}><InterfaceIcon name="bot" />{t("libraryAgentInstructions")}</MenuV2.Item>
              <MenuV2.Separator />
              <MenuV2.Item onSelect={() => addResource("subpage")}><InterfaceIcon name="square-plus" />{t("addSubpage")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => pickReference("page")}><InterfaceIcon name="file-text" />{t("libraryLinkPage")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => pickReference("file")}><InterfaceIcon name="file-input" />{t("libraryLinkFile")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => pickReference("chat")}><InterfaceIcon name="message-square" />{t("libraryLinkChat")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => addResource("attachment")}><InterfaceIcon name="paperclip" />{t("libraryAttachFile")}</MenuV2.Item>
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
      </div>
  )
  return (
    <div ref={editorViewport} class="wb-library-editor" data-component="library-page-editor" style={referenceIcons}>
      <Show when={props.toolbar} fallback={toolbar()}>{(mount) => <Portal mount={mount()}>{toolbar()}</Portal>}</Show>
      <article ref={documentPage} class="wb-document wb-document-inline"
        onPointerLeave={() => { if (!blockDrag && !state.blockOptions) set("blockHandle", undefined) }}
        onKeyDown={(event) => {
        if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return
        event.preventDefault()
        void props.onSave()
      }}>
        <h1 aria-label={props.value.title}>
          <textarea class="wb-inline-title" aria-label={t("title")} placeholder={t("libraryUntitledPage")} maxlength={200}
            rows={1} value={props.value.title} disabled={props.disabled}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) event.preventDefault()
            }}
            onInput={(event) => {
              const input = event.currentTarget
              if (input.value.includes("\n")) input.value = input.value.replaceAll("\n", "")
              props.onChange({ title: input.value })
            }} />
        </h1>
        <button type="button" class="wb-page-location" onClick={props.onLocation}>
          <span>{t("libraryLocatedIn")}</span><WorkbenchIcon name="space" size={15} /><span>{props.location}</span>
        </button>
        <Show when={props.descriptionVisible || props.value.description}>
          <input class="wb-document-description" aria-label={t("description")} placeholder={t("description")} maxlength={2000}
            value={props.value.description} disabled={props.disabled} onInput={(event) => props.onChange({ description: event.currentTarget.value })} />
        </Show>
        <div
          ref={editor}
          class="wb-page-content"
          role="textbox"
          aria-label={t("content")}
          aria-multiline="true"
          aria-readonly={props.disabled}
          contentEditable={!props.disabled}
          data-placeholder={t("libraryPagePlaceholder")}
          onInput={(event) => {
            if (event instanceof InputEvent && event.isComposing) return
            const inserted = event instanceof InputEvent && event.inputType.startsWith("insert") ? event.data ?? "" : ""
            updateMention(inserted)
            updateSlash(inserted)
            change()
          }}
          onCompositionEnd={(event) => { updateMention(event.data); updateSlash(event.data); change() }}
          onChange={(event) => {
            if (!(event.target instanceof HTMLInputElement) || event.target.type !== "checkbox") return
            event.target.toggleAttribute("checked", event.target.checked)
            change()
          }}
          onClick={(event) => {
            if (!(event.target instanceof Element)) return
            const anchor = event.target.closest<HTMLAnchorElement>("a")
            if (anchor) {
              event.preventDefault()
              const id = anchor.dataset.pageReference
              const kind = anchor.dataset.pageReferenceKind
              if (id && itemID.test(id) && (kind === "page" || kind === "file" || kind === "space" || kind === "folder"))
                props.onOpenReference(id, kind)
              const chat = anchor.dataset.pageChat
              if (chat && /^ses[a-zA-Z0-9_-]{1,120}$/.test(chat)) props.onOpenChat(chat)
              if (anchor.hasAttribute("data-page-prompt") && anchor.textContent?.trim())
                void props.onAsk(anchor.textContent.trim())
              const href = anchor.getAttribute("href")
              if (!id && !chat && href && /^https?:\/\//i.test(href)) platform.openLink(href)
              return
            }
            if (!event.shiftKey) return
            const cell = event.target.closest("td, th")
            const first = state.table?.cell
            if (cell && first && cell.closest("table") === first.closest("table")) chooseTable(first, true, cell)
          }}
          onDblClick={(event) => {
            if (props.disabled || !(event.target instanceof Element)) return
            const mark = event.target.closest<HTMLElement>("[data-page-comment]")
            if (mark) set("comment", { mark, text: mark.dataset.pageComment ?? "" })
          }}
          onPointerOver={(event) => {
            if (!(event.target instanceof Element) || !event.target.closest("table")) return
            chooseTable(event.target)
          }}
          onPointerMove={(event) => {
            if (props.disabled || state.blockOptions || blockDrag || state.mention || state.slash) return
            const block = pageBlock(event.target)
            if (block && block.tagName !== "TABLE" && block !== state.generation?.anchor) showHandle(block)
            else set("blockHandle", undefined)
          }}
          onContextMenu={(event) => {
            if (props.disabled || !(event.target instanceof Element) || !event.target.closest("table")) return
            event.preventDefault()
            set("tableMenu", undefined)
            chooseTable(event.target, true)
            set({ tableMenu: "table", selection: undefined })
          }}
          onPaste={(event) => {
            if (props.disabled || !event.clipboardData) return
            event.preventDefault()
            rememberSelection()
            const html = event.clipboardData.getData("text/html")
            const text = event.clipboardData.getData("text/plain")
            if (html) return format("insertHTML", sanitizeMarkdown(html))
            if (/^\s*(?:#{1,6}\s|[-*]\s|>\s|```|\|.*\|)/m.test(text))
              return format("insertHTML", sanitizeMarkdown(renderEditableMarkdown(text)))
            format("insertText", text)
          }}
          onDrop={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
            if (state.slash) {
              if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && slashNavigate?.(event.key)) {
                event.preventDefault()
                event.stopPropagation()
                return
              }
              if (["Tab", "Backspace", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) closeSlash()
            }
            if (state.mention) {
              if (event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                closeMention()
                return
              }
              if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
                (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter")) {
                mentionNavigate?.(event.key)
                event.preventDefault()
                event.stopPropagation()
                return
              }
              if (["Tab", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) closeMention()
            }
            if (event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && !event.getModifierState("AltGraph")) {
              const style = event.code === "Digit4" ? "orderedList" : event.code === "Digit5" ? "bulletList" : event.code === "Digit6" ? "taskList" : undefined
              if (style) {
                event.preventDefault()
                rememberSelection()
                formatBlockStyle(style)
                return
              }
            }
          }}
        />
        <Show when={state.slash}>{(position) => (
          <LibrarySlashMenu position={position().position} onSelect={chooseSlash}
            onClose={closeSlash} bind={(navigate) => { slashNavigate = navigate }} />
        )}</Show>
        <Show when={!props.disabled && !state.mention && !state.selection && !state.proposal && state.blockHandle}>
          {(handle) => (
            <>
              <button type="button" class="wb-page-block-handle" title={t("libraryMoveBlock")}
                aria-label={t("libraryMoveBlock")} aria-haspopup="menu" aria-expanded={state.blockOptions}
                style={{ left: `${handle().x}px`, top: `${handle().y}px` }}
                onClick={() => {
                  if (skipBlockClick) {
                    skipBlockClick = false
                    return
                  }
                  set("blockOptions", !state.blockOptions)
                  if (state.blockOptions) queueMicrotask(() => blockMenu?.querySelector("button")?.focus())
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0) return
                  skipBlockClick = false
                  blockDrag = { element: handle().element, x: event.clientX, y: event.clientY, moved: false }
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  if (!blockDrag || !documentPage) return
                  if (!blockDrag.moved && Math.hypot(event.clientX - blockDrag.x, event.clientY - blockDrag.y) < 5) return
                  if (!blockDrag.moved) set("blockOptions", false)
                  blockDrag.moved = true
                  const target = pageBlock(document.elementFromPoint(event.clientX, event.clientY))
                  if (!target || sectionBlocks(blockDrag.element).includes(target)) return set("blockDrop", undefined)
                  const bounds = target.getBoundingClientRect()
                  const before = event.clientY < (bounds.top + bounds.bottom) / 2
                  if (target === state.blockDrop?.target && before === state.blockDrop.before) return
                  set("blockDrop", { target, before, y: (before ? bounds.top : bounds.bottom) - documentPage.getBoundingClientRect().top })
                }}
                onPointerUp={() => {
                  const drag = blockDrag
                  const drop = state.blockDrop
                  blockDrag = undefined
                  skipBlockClick = !!drag?.moved
                  if (drag?.moved && drop) moveBlock(drag.element, drop.target, drop.before)
                  set("blockDrop", undefined)
                }}
                onLostPointerCapture={() => { blockDrag = undefined; set("blockDrop", undefined) }}>
                <span aria-hidden="true">⠿</span>
              </button>
              <Show when={state.blockOptions}>
                <div ref={blockMenu} class="prompt-mention-popover wb-page-move-menu" role="menu" aria-label={t("libraryMoveBlock")}
                  style={{ left: `${handle().x}px`, top: `${handle().y + 26}px` }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.stopPropagation()
                      set("blockOptions", false)
                    }
                  }}>
                  <button type="button" class="prompt-mention-option" role="menuitem" onClick={() => {
                    set("blockOptions", false)
                    insertAfter(handle().element)
                  }}>{t("libraryTableInsertBelow")}</button>
                  <button type="button" class="prompt-mention-option" role="menuitem"
                    onClick={() => moveByOne(handle().element, -1)}>{t("libraryBlockMoveUp")}</button>
                  <button type="button" class="prompt-mention-option" role="menuitem"
                    onClick={() => moveByOne(handle().element, 1)}>{t("libraryBlockMoveDown")}</button>
                </div>
              </Show>
            </>
          )}
        </Show>
        <Show when={state.blockDrop}>{(drop) => <div class="wb-page-block-drop" aria-hidden="true" style={{ top: `${drop().y}px` }} />}</Show>
        <Show when={state.mention}>{(mention) => (
          // A cold picker query must not suspend the editor that owns the caret.
          <Suspense fallback={
            <div class="prompt-mention-popover wb-page-mention" role="group"
              aria-label={t(mention().kind === "chat" ? "libraryLinkChat" : "libraryReference")}
              data-side={mention().position?.above ? "above" : "below"} style={libraryInlineMenuStyle(mention().position)}>
              <div class="wb-picker-status"><WebLoading /></div>
            </div>
          }>
            <PersonalLibraryPicker server={server()} title={t(mention().kind === "chat" ? "libraryLinkChat" : "libraryReference")}
              kind={mention().kind} includeChats exclude={props.value.id}
              inline={{
                get query() { return mention().text },
                get position() { return mention().position },
                bind: (navigate) => { mentionNavigate = navigate },
                close: () => {
                  selection = referencePosition() ?? selection
                  closeMention()
                  restoreSelection()
                },
              }}
              onSelect={(item) => {
                const position = referencePosition()
                const typed = state.mention?.text !== undefined
                if (typed && !position) return
                insertReference(item, undefined, position)
                closeMention()
              }} />
          </Suspense>
        )}</Show>
        <Show when={state.proposal?.action === "revise" ? state.proposal : undefined}>{(proposal) => reviewProposal(proposal)}</Show>
        <For each={state.imageBlocks}>{(block) => (
          <Portal mount={block}>
            <div class="wb-image-block-body" contentEditable={false}>
              <span class="wb-image-block-mark" aria-hidden="true"><WorkbenchIcon name="image" size={17} /><i>+</i></span>
              <div class="wb-image-block-actions" role="group" aria-label={t("libraryImage")}>
                <button type="button" disabled title={t("libraryImageGenerationUnavailable")}>
                  <span aria-hidden="true">✧</span>{t("libraryImageGenerate")}
                </button>
                <button type="button" disabled={props.disabled} onClick={() => { imageTarget = block; addResource("image") }}>
                  <InterfaceIcon name="paperclip" size={14} />{t("libraryAddPicture")}
                </button>
              </div>
            </div>
          </Portal>
        )}</For>
        <Show when={state.generation}>{(generation) => (
          <Portal mount={generation().anchor}>
            <div onKeyDown={(event) => {
              if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
              event.preventDefault()
              event.stopPropagation()
              closeGeneration(true)
            }}>
              <Show when={state.proposal?.action !== "revise" ? state.proposal : undefined} fallback={
                <section class="wb-page-generate" aria-label={t(generation().kind === "visualization" ? "libraryVisualize" : "libraryGenerate")}
                  aria-busy={generation().pending}>
                  <button class="wb-page-generate-close" type="button" aria-label={t("cancel")} title={t("cancel")}
                    onClick={() => closeGeneration(true)}><Icon name="close-small" size="small" /></button>
                  <div class="wb-page-generate-mark">
                    <span aria-hidden="true">✧</span>
                    <Show when={generation().pending}><span role="status">{t("libraryGenerating")}</span></Show>
                  </div>
                  <form class="wb-page-generate-form" onSubmit={(event) => { event.preventDefault(); void submitGeneration() }}>
                    <textarea aria-label={t(generation().kind === "visualization" ? "libraryVisualizationPrompt" : "libraryGenerationPrompt")}
                      placeholder={t(generation().kind === "visualization" ? "libraryVisualizationPrompt" : "libraryGenerationPrompt")}
                      value={generation().prompt} maxlength={generation().kind === "visualization" ? 5000 : 6000}
                      rows={1} readOnly={generation().pending} disabled={props.disabled}
                      ref={(element) => queueMicrotask(() => element.isConnected && element.focus({ preventScroll: true }))}
                      onInput={(event) => set("generation", { prompt: event.currentTarget.value, error: "" })}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return
                        event.preventDefault()
                        event.currentTarget.form?.requestSubmit()
                      }} />
                    <ProposalModelPicker disabled={props.disabled || generation().pending} />
                    <button class="wb-page-generate-submit" type="submit" aria-label={t("libraryCreateProposal")} title={t("libraryCreateProposal")}
                      disabled={props.disabled || generation().pending || !generation().prompt.trim()}><Icon name="arrow-up" size="small" /></button>
                  </form>
                  <Show when={generation().error}><p class="wb-page-generate-error" role="alert">{generation().error}</p></Show>
                </section>
              }>{(proposal) => reviewProposal(proposal, true)}</Show>
            </div>
          </Portal>
        )}</Show>
        <Show when={!props.disabled && state.table}>
          {(table) => <LibraryTableControls table={table().element} cell={table().cell} columns={table().columns}
            open={state.tableMenu} updatedAt={props.updatedAt} version={state.tableVersion}
            onOpenChange={(kind) => set("tableMenu", kind)}
            onChange={changeTable}
            onMutation={(row, column) => refocusTable(table().element, row, column)}
            onSave={props.onSave}
            onInsertBelow={() => insertAfter(table().element)}
            onDelete={() => deleteTable(table().element)}
            asMarkdown={() => {
              const copy = table().element.cloneNode(true) as HTMLTableElement
              copy.getAttributeNames().filter(isLibraryTableMetadata).forEach((name) => copy.removeAttribute(name))
              copy.querySelector("[data-page-table-width-group]")?.remove()
              copy.style.removeProperty("--page-table-measured-width")
              return markdown.turndown(copy.outerHTML)
            }} />}
        </Show>
        <Show when={!props.disabled && !state.comment && state.selection}>
          {(position) => <div class="wb-inline-tools wb-selection-tools" data-page-selection-tools="" role="group" aria-label={t("libraryTextFormat")}
            ref={(bar) => {
              formatBar = bar
              const observer = new ResizeObserver(positionFormatBar)
              observer.observe(bar)
              onCleanup(() => {
                observer.disconnect()
                if (formatBar === bar) formatBar = undefined
              })
            }}>
            <For each={inlineFormats}>{(item) => (
              <button type="button" title={t(item.label)} aria-label={t(item.label)} data-format={item.command}
                aria-pressed={position().formats.includes(item.command)}
                onPointerDown={(event) => event.preventDefault()} onClick={() => format(item.command)}><LibraryFormatIcon name={item.command} /></button>
            )}</For>
            <button type="button" title={t("libraryInlineCode")} aria-label={t("libraryInlineCode")}
              aria-pressed={position().formats.includes("code")}
              onPointerDown={(event) => event.preventDefault()} onClick={inlineCode}><InterfaceIcon name="code-xml" size={16} /></button>
            <button type="button" title={t("libraryLink")} aria-label={t("libraryLink")} onPointerDown={(event) => event.preventDefault()}
              onClick={() => addResource("link")}><InterfaceIcon name="link" size={16} /></button>
            <MenuV2 placement="bottom-start" gutter={5} open={state.blockMenu} onOpenChange={(open) => set("blockMenu", open)}>
              <MenuV2.Trigger class="wb-block-style" aria-label={t("libraryParagraphType")}>
                {t(libraryPageBlockStyles.find((style) => style.id === position().block)?.label ?? "libraryParagraph")}<Icon name="chevron-down" size="small" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-page-block-menu">
                  <MenuV2.RadioGroup value={position().block} onChange={(value) => {
                    const style = libraryPageBlockStyles.find((style) => style.id === value)
                    if (style) formatBlockStyle(style.id)
                  }}>
                    <For each={libraryPageBlockStyles}>{(style) =>
                      <MenuV2.RadioItem closeOnSelect value={style.id}
                        shortcut={style.id in blockShortcuts ? `Ctrl+Alt+${blockShortcuts[style.id as keyof typeof blockShortcuts]}` : undefined}>
                        {t(style.label)}
                      </MenuV2.RadioItem>}
                    </For>
                  </MenuV2.RadioGroup>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
            <span class="wb-page-format-divider" aria-hidden="true" />
            <button type="button" onPointerDown={(event) => event.preventDefault()} onClick={() => addResource("revise")}>
              <InterfaceIcon name="sparkles" size={15} />{t("libraryAskChange")}
            </button>
            <button type="button" disabled={!position().commentable} onPointerDown={(event) => event.preventDefault()} onClick={selectedComment}>
              <Icon name="comment" size="small" />{t("libraryBlockComment")}
            </button>
          </div>}
        </Show>
      </article>
      <Show when={state.comment}>{(comment) => (
        <WorkbenchSheet title={t("libraryBlockCommentTitle")} onClose={() => set("comment", undefined)}>
          <form class="wb-use-form" onSubmit={(event) => { event.preventDefault(); saveComment() }}>
            <label>{t("libraryBlockComment")}
              <textarea maxlength={2000} value={comment().text} onInput={(event) => set("comment", "text", event.currentTarget.value)} />
            </label>
            <button class="wb-primary" type="submit" disabled={!comment().mark && !comment().text.trim()}>{t("save")}</button>
          </form>
        </WorkbenchSheet>
      )}</Show>
      <Show when={state.resource}>
        <WorkbenchSheet title={t({
          image: "libraryImage", link: "libraryLink", attachment: "libraryAttachFile", subpage: "addSubpage",
          video: "libraryVideo", audio: "libraryAudio",
          prompt: "libraryReusablePrompt", task: "libraryTaskBlock", instructions: "libraryAgentInstructions",
          revise: "libraryAskChange",
        }[state.resource as Exclude<ResourceInput, "">] as Parameters<typeof t>[0])} onClose={() => {
          if (proposalRequest) proposalRequest.abort()
          if (!state.resourcePending || proposalRequest) set("resource", "")
        }}>
          <form class="wb-use-form" onSubmit={(event) => {
            event.preventDefault()
            void submitResource()
          }}>
            <Show when={state.resourceError}><p class="wb-library-error" role="alert">{state.resourceError}</p></Show>
            <Show when={state.resource === "image" || state.resource === "audio" || state.resource === "video" || state.resource === "attachment"}>
              <label>{t(state.resource === "image" ? "libraryUploadImage" : state.resource === "audio" ? "libraryUploadAudio" :
                state.resource === "video" ? "libraryUploadVideo" : "uploadFiles")}
                <input type="file" accept={state.resource === "attachment" ? undefined : `${state.resource}/*`} disabled={state.resourcePending}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    const media = state.resource
                    if (file) void attachFile(file, media === "image" || media === "audio" || media === "video" ? media : undefined)
                    event.currentTarget.value = ""
                  }} />
              </label>
            </Show>
            <Show when={state.resource === "image" || state.resource === "link"}>
              <label>{t("libraryAddress")}<input type="url" required value={state.address} onInput={(event) => set("address", event.currentTarget.value)} /></label>
            </Show>
            <Show when={state.resource === "subpage"}>
              <label>{t("title")}<input type="text" maxlength={200} value={state.address} onInput={(event) => set("address", event.currentTarget.value)} /></label>
            </Show>
            <Show when={state.resource === "prompt" || state.resource === "task" || state.resource === "instructions" ||
              state.resource === "revise"}>
              <Show when={state.resource === "revise" && state.selectedText}>
                <figure class="wb-page-request-selection">
                  <figcaption>{t("librarySelectedPassage")}</figcaption>
                  <blockquote>{state.selectedText}</blockquote>
                </figure>
              </Show>
              <label>{t("libraryPromptText")}<textarea maxlength={6000} value={state.address}
                placeholder={state.resource === "revise" ? t("libraryChangeHint") : undefined}
                onInput={(event) => set("address", event.currentTarget.value)} /></label>
            </Show>
            <Show when={state.resource !== "attachment" && state.resource !== "video" && state.resource !== "audio"}>
              <footer class="wb-page-request-actions">
                <Show when={state.resource === "revise"}>
                  <ProposalModelPicker disabled={props.disabled || state.resourcePending} />
                </Show>
                <button class="wb-primary" type="submit" disabled={state.resourcePending ||
                  (state.resource === "link" || state.resource === "image" ? !safeAddress() : !state.address.trim())}>
                  {t(state.resourcePending ? "loading" : state.resource === "revise"
                    ? "libraryCreateProposal" : "libraryInsert")}
                </button>
              </footer>
            </Show>
          </form>
        </WorkbenchSheet>
      </Show>
    </div>
  )
}

function selectedText(range: Range) {
  const root = range.commonAncestorContainer
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const parts: TextSelection[] = []
  for (let node = root instanceof Text ? root : walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !range.intersectsNode(node)) continue
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : node.length
    if (start < end) parts.push({ node, start, end })
  }
  return parts
}

function activeInlineFormats(editor: HTMLElement, parts: TextSelection[]) {
  if (!parts.length) return []
  const formats: InlineCommand[] = inlineFormats.filter((format) => parts.every(({ node }) => {
    for (let parent = node.parentElement; parent && parent !== editor; parent = parent.parentElement) {
      if (parent.matches(format.selector)) return true
      const style = parent.style
      if (format.command === "bold" && (style.fontWeight === "bold" || Number(style.fontWeight) >= 600)) return true
      if (format.command === "italic" && /^(italic|oblique)/.test(style.fontStyle)) return true
      const decoration = style.textDecorationLine || style.textDecoration
      if (format.command === "underline" && decoration.includes("underline")) return true
      if (format.command === "strikeThrough" && decoration.includes("line-through")) return true
    }
    return false
  })).map((format) => format.command)
  if (parts.every(({ node }) => node.parentElement?.closest("code") && !node.parentElement.closest("pre"))) formats.push("code")
  return formats
}

function removeSelectedCode(wrapper: Element, first: TextSelection, last: TextSelection) {
  // Extract each side from the wrapper's boundary so nested emphasis remains on both sides and on the selected text.
  const tail = document.createRange()
  tail.selectNodeContents(wrapper)
  tail.setStart(last.node, last.end)
  const after = tail.extractContents()
  const head = document.createRange()
  head.selectNodeContents(wrapper)
  head.setEnd(first.node, first.start)
  const before = head.extractContents()
  for (const [content, edge] of [[before, "before"], [after, "after"]] as const) {
    if (!content.textContent && !content.querySelector("img, br")) continue
    content.querySelectorAll("code").forEach((nested) => {
      if (!nested.textContent && !nested.querySelector("img, br")) nested.remove()
    })
    const side = wrapper.cloneNode(false) as Element
    side.append(content)
    wrapper[edge](side)
  }
  wrapper.querySelectorAll("code").forEach((nested) => nested.replaceWith(...nested.childNodes))
  wrapper.replaceWith(...wrapper.childNodes)
}

function selectTextOffsets(editor: HTMLElement, start: number, end: number) {
  const range = document.createRange()
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  let offset = 0
  let started = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue
    const next = offset + node.length
    if (!started && start < next) {
      range.setStart(node, start - offset)
      started = true
    }
    if (started && end <= next) {
      range.setEnd(node, end - offset)
      const active = window.getSelection()
      active?.removeAllRanges()
      active?.addRange(range)
      return
    }
    offset = next
  }
}
