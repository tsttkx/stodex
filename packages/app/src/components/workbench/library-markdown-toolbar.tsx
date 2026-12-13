import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { For, Show, createEffect, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useWorkbenchText } from "./copy"
import { LibraryFormatIcon } from "./icon"
import { WorkbenchSheet } from "./sheet"
import { formatFencedMarkdownRange, formatMarkdownRange, markdownSourceRange, selectedMarkdownStyle, type MarkdownFormat } from "./library-markdown-format"

const styles = [
  { id: "paragraph", label: "libraryMdBody" },
  { id: "heading1", label: "libraryBlockHeading1" },
  { id: "heading2", label: "libraryBlockHeading2" },
  { id: "heading3", label: "libraryBlockHeading3" },
  { id: "orderedList", label: "libraryMdNumbered" },
  { id: "bulletList", label: "libraryBlockBulletList" },
  { id: "taskList", label: "libraryMdChecklist" },
] as const

export function LibraryMarkdownToolbar(props: {
  root: () => HTMLElement | null | undefined
  source: (root: HTMLDivElement) => string | undefined
  apply: (source: string) => void
  disabled: boolean
}) {
  const t = useWorkbenchText()
  const [state, set] = createStore({ position: undefined as { x: number; y: number; above: boolean } | undefined,
    style: undefined as ReturnType<typeof selectedMarkdownStyle> | undefined, menu: false, link: false, url: "", error: "" })
  let selection: Range | undefined
  let bar: HTMLDivElement | undefined
  let restoring = false
  let frame = 0
  let observer: MutationObserver | undefined
  const sync = () => {
    if (state.menu || state.link || restoring) return
    const root = props.root()
    const selected = window.getSelection()
    const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : undefined
    if (props.disabled || !root || !range || !root.contains(range.commonAncestorContainer) || !range.toString().trim()) {
      selection = undefined
      return set("position", undefined)
    }
    const box = range.getBoundingClientRect()
    const scroll = root.closest(".web-file-preview-text")?.getBoundingClientRect() ?? root.getBoundingClientRect()
    if (box.bottom <= scroll.top || box.top >= scroll.bottom) return set("position", undefined)
    selection = range.cloneRange()
    const width = bar?.offsetWidth ?? 148
    const left = Math.max(0, scroll.left) + 6
    const right = Math.min(innerWidth, scroll.right) - 6
    const first = Array.from(range.getClientRects()).find(rect => rect.width && rect.bottom > scroll.top && rect.right > left && rect.left < right) ?? box
    const x = Math.max(left, Math.min(right - width, (Math.max(left, first.left) + Math.min(right, first.right) - width) / 2))
    const upper = Math.max(0, scroll.top) + 4
    const lower = Math.min(innerHeight, scroll.bottom) - 4
    const height = bar?.offsetHeight ?? 36
    // Keep the toolbar and its menu together, outside the full multi-line selection.
    const above = box.top - upper >= height + 4 && (lower - box.bottom < height + 4 || box.top >= innerHeight - box.bottom)
    const y = above ? box.top - height - 4 : Math.min(box.bottom + 4, lower - height)
    set({ style: selectedMarkdownStyle(range), position: { x, y: Math.max(upper, y), above } })
  }
  const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(sync) }
  const shortcut = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "e") return
    if (!selection || state.menu || state.link || props.disabled || !props.root()?.contains(event.target as Node)) return
    event.preventDefault()
    apply("code")
  }
  onMount(() => {
    document.addEventListener("selectionchange", schedule)
    document.addEventListener("keydown", shortcut)
    document.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
  })
  onCleanup(() => {
    document.removeEventListener("selectionchange", schedule)
    document.removeEventListener("keydown", shortcut)
    document.removeEventListener("scroll", schedule, true)
    window.removeEventListener("resize", schedule)
    cancelAnimationFrame(frame)
    observer?.disconnect()
  })
  createEffect(() => { if (props.disabled) set("position", undefined) })
  const apply = (format: MarkdownFormat, url = "") => {
    const root = props.root()
    const range = selection
    if (!range || !(root instanceof HTMLDivElement) || !root.contains(range.commonAncestorContainer)) return
    const source = props.source(root)
    if (source === undefined) return
    const node = range.commonAncestorContainer
    const element = node instanceof Element ? node : node.parentElement
    if (!element?.closest("pre") && Array.from(root.querySelectorAll("pre")).some(pre => range.intersectsNode(pre)))
      return set("error", t("libraryMarkdownFormatSource"))
    const offsets = markdownSourceRange(root, range, source)
    const parent = element?.closest(({ bold: "strong,b", italic: "em,i", code: "code", link: "a" } as Partial<Record<MarkdownFormat,string>>)[format] ?? "[data-no-format-parent]")
    const entire = parent && document.createRange()
    if (entire && parent) entire.selectNodeContents(parent)
    const enclosing = entire ? markdownSourceRange(root, entire, source) : undefined
    const updated = offsets && (element?.closest("pre")
      ? formatFencedMarkdownRange(source, offsets.start, offsets.end, format, url)
      : formatMarkdownRange(source, offsets.start, offsets.end, format, url, enclosing))
    if (updated === undefined) return set("error", t("libraryMarkdownFormatSource"))
    set({ link: false, menu: false, error: "" })
    if (updated === source) return
    const leading = document.createRange()
    leading.selectNodeContents(root)
    leading.setEnd(range.startContainer, range.startOffset)
    const previousOffset = leading.toString().length
    const text = range.toString()
    const top = root.closest(".web-file-preview-text")?.scrollTop
    const container = root.closest(".wb-markdown-writing")
    if (!container) return
    observer?.disconnect()
    restoring = true
    const restore = () => {
      const next = props.root()
      if (!next || next === root || next.getAttribute("aria-busy") === "true" || !next.childNodes.length) return
      observer?.disconnect()
      restoring = false
      const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT)
      const nodes: Node[] = []
      for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node)
      const raw = nodes.map((n) => n.textContent).join("")
      let nearest = -1
      for (let i = raw.indexOf(text); i !== -1; i = raw.indexOf(text, i + text.length)) {
        if (nearest < 0 || Math.abs(previousOffset - i) < Math.abs(previousOffset - nearest)) nearest = i
      }
      const scroller = next.closest(".web-file-preview-text")
      if (scroller && top !== undefined) scroller.scrollTop = top
      if (nearest < 0) return sync()
      const result = document.createRange()
      let at = 0
      for (const node of nodes) {
        const end = at + (node.textContent?.length ?? 0)
        if (at <= nearest && nearest < end) result.setStart(node, nearest - at)
        if (at < nearest + text.length && nearest + text.length <= end) { result.setEnd(node, nearest + text.length - at); break }
        at = end
      }
      next.focus({ preventScroll: true })
      const active = window.getSelection()
      active?.removeAllRanges()
      active?.addRange(result)
      sync()
    }
    observer = new MutationObserver(restore)
    observer.observe(container, { childList: true, attributes: true, subtree: true })
    props.apply(updated)
  }
  return <>
    <Show when={state.position}>{(position) =>
      <div ref={(element) => { bar = element; schedule() }} class="wb-md-formatbar" role="toolbar" aria-label={t("libraryTextFormat")}
        style={{ left: position().x + "px", top: position().y + "px" }}>
        <For each={["link","bold","italic"] as const}>{(format) => {
          const label = t(({ bold:"libraryBold", italic:"libraryItalic", link:"libraryLink" } as const)[format])
          return <button type="button" title={label} aria-label={label} aria-pressed={!!state.style?.[format]}
            onPointerDown={(e) => e.preventDefault()} onClick={() => format === "link" ? set({ link: true, url: state.style?.link ?? "", error: "" }) : apply(format)}>
            {format === "link" ? <InterfaceIcon name="link" size={16} /> : <LibraryFormatIcon name={format} />}
          </button>
        }}</For>
        <MenuV2 placement={position().above ? "top-start" : "bottom-start"} flip={false} gutter={4} modal={false}
          open={state.menu} onOpenChange={(menu) => set("menu", menu)}>
          <MenuV2.Trigger disabled={state.style?.inTable} aria-label={t("libraryParagraphType")}>{t(styles.find((s) => s.id === state.style?.block)?.label ?? "libraryMdBody")}<Icon name="chevron-down" size="small" /></MenuV2.Trigger>
          <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu wb-md-style-menu" onCloseAutoFocus={(event) => {
            event.preventDefault()
            const root = props.root()
            if (restoring || !selection || !root?.contains(selection.commonAncestorContainer)) return
            root.focus({ preventScroll: true })
            const active = window.getSelection()
            active?.removeAllRanges()
            active?.addRange(selection)
          }}>
            <MenuV2.RadioGroup value={styles.find((s) => s.id === state.style?.block)?.id ?? "paragraph"}>
              <For each={styles}>{(s) =>
                <MenuV2.RadioItem closeOnSelect value={s.id} onSelect={() => apply(s.id)}>{t(s.label)}</MenuV2.RadioItem>
              }</For>
            </MenuV2.RadioGroup>
          </MenuV2.Content></MenuV2.Portal>
        </MenuV2>
      </div>
    }</Show>
    <Show when={state.link}><WorkbenchSheet title={t("libraryLink")} onClose={() => set({ link: false, error: "" })}>
      <form class="wb-use-form" onSubmit={(e) => { e.preventDefault(); apply("link", state.url.trim()) }}>
        <label>{t("libraryAddress")}<input autofocus value={state.url} placeholder="https://" onInput={(e) => set("url", e.currentTarget.value)} /></label>
        <Show when={state.error}><p role="alert">{state.error}</p></Show>
        <button class="wb-primary" disabled={!state.url.trim()}>{t("save")}</button>
      </form>
    </WorkbenchSheet></Show>
    <Show when={!state.link && state.error}><p class="wb-error" role="alert">{state.error}</p></Show>
  </>
}
