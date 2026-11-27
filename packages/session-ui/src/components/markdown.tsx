import { useOptionalDialog } from "@stodex-ai/ui/context/dialog"
import { ImagePreview } from "@stodex-ai/ui/image-preview"
import { useMarked } from "@stodex-ai/ui/context/marked"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import morphdom from "morphdom"
import { checksum } from "@stodex-ai/core/util/encode"
import {
  type Accessor,
  type ComponentProps,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  getOwner,
  onCleanup,
  runWithOwner,
  type Setter,
  splitProps,
} from "solid-js"
import { isServer, render } from "solid-js/web"
import { Icon as IconV2 } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"
import { bundledLanguages } from "shiki"
import { canReusePendingBlock, project, type Block, type Projection } from "./markdown-stream"
import {
  disposeStreamingCode,
  highlightStreamingCode,
  MarkdownWorkerDisposedError,
  MarkdownWorkerSupersededError,
  MarkdownWorkerUnavailableError,
} from "./markdown-worker"
import { markdownBlockKey, type MarkdownToken } from "./markdown-worker-protocol"
import { shouldResetCodeTokens, type RenderedCodeState } from "./markdown-code-state"
import { getCachedMarkdown, sanitizeMarkdown, touchCachedMarkdown, type MarkdownCacheEntry } from "./markdown-cache"
import { inlineCodeKind } from "./markdown-inline-code-kind"
import { useFileLink } from "../context/file-link"

type RenderedBlock =
  | (MarkdownCacheEntry & { key: string; mode: Exclude<Block["mode"], "code"> })
  | {
      key: string
      mode: "code"
      raw: string
      hash: string
      language: string
      complete: boolean
      generation: number
      stable: MarkdownToken[]
      unstable: MarkdownToken[]
    }

type RenderResult = {
  text: string
  blocks: RenderedBlock[]
}

const renderedCodeTokens = new WeakMap<HTMLDivElement, RenderedCodeState>()

function escape(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function fallback(markdown: string) {
  return escape(markdown).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>")
}

async function code(text: string, language: string | undefined, key: string, complete = false) {
  const name = language && Object.hasOwn(bundledLanguages, language) ? language : "text"
  try {
    const result = await highlightStreamingCode(key, text, name, complete)
    return { language: name, generation: result.generation, stable: result.stable, unstable: result.unstable }
  } catch (error) {
    if (
      !(error instanceof MarkdownWorkerDisposedError) &&
      !(error instanceof MarkdownWorkerSupersededError) &&
      !(error instanceof MarkdownWorkerUnavailableError)
    )
      console.error("Markdown highlighting worker failed", error)
    return { language: name, generation: 0, stable: [], unstable: [[text, ""] as MarkdownToken] }
  }
}

type CopyLabels = {
  copy: string
  copied: string
}

type CopyButtonState = {
  setLabels: Setter<CopyLabels>
  setCopied: Setter<boolean>
  dispose: () => void
}

const copyButtonState = new WeakMap<HTMLElement, CopyButtonState>()

const urlPattern = /^https?:\/\/[^\s<>()`"']+$/

function codeUrl(text: string) {
  const href = text.trim().replace(/[),.;!?]+$/, "")
  if (!urlPattern.test(href)) return
  try {
    const url = new URL(href)
    return url.toString()
  } catch {
    return
  }
}

function createCopyButton(labels: CopyLabels) {
  const host = document.createElement("div")
  host.setAttribute("data-slot", "markdown-copy-button")

  const state: Partial<CopyButtonState> = {}
  const dispose = render(() => {
    const [labelState, setLabels] = createSignal(labels, { equals: false })
    const [copied, setCopied] = createSignal(false)
    state.setLabels = setLabels
    state.setCopied = setCopied
    return <MarkdownCopyButton labels={labelState} copied={copied} />
  }, host)
  state.dispose = dispose
  copyButtonState.set(host, state as CopyButtonState)
  return host
}

function MarkdownCopyButton(props: { labels: Accessor<CopyLabels>; copied: Accessor<boolean> }) {
  const label = () => (props.copied() ? props.labels().copied : props.labels().copy)
  return (
    <TooltipV2 placement="top" value={label()}>
      <IconButtonV2
        type="button"
        size="normal"
        variant="ghost-muted"
        aria-label={label()}
        icon={
          <>
            <IconV2 name="outline-copy" data-copy-icon />
            <IconV2 name="check" data-check-icon />
          </>
        }
      />
    </TooltipV2>
  )
}

function setCopyState(host: HTMLElement, labels: CopyLabels, copied: boolean) {
  const state = copyButtonState.get(host)
  state?.setLabels(labels)
  state?.setCopied(copied)
  if (copied) {
    host.setAttribute("data-copied", "true")
    return
  }
  host.removeAttribute("data-copied")
}

function disposeCopyButton(host: HTMLElement) {
  copyButtonState.get(host)?.dispose()
  copyButtonState.delete(host)
}

function disposeCopyButtons(root: Element) {
  const hosts = [
    ...(root instanceof HTMLElement && root.getAttribute("data-slot") === "markdown-copy-button" ? [root] : []),
    ...Array.from(root.querySelectorAll('[data-slot="markdown-copy-button"]')).filter(
      (el): el is HTMLElement => el instanceof HTMLElement,
    ),
  ]
  hosts.forEach(disposeCopyButton)
}

const shellLanguages = new Set(["bash", "sh", "shell", "zsh", "fish", "console", "terminal"])

function codeKind(language: string | undefined) {
  const value = language?.toLowerCase()
  if (!value) return
  if (shellLanguages.has(value)) return "shell"
}

function codeLanguage(block: HTMLPreElement) {
  if (block.dataset.language) return block.dataset.language
  const code = block.querySelector("code")
  if (!(code instanceof HTMLElement)) return
  return code.className.match(/(?:^|\s)language-([^\s]+)/)?.[1]
}

function applyCodeMetadata(wrapper: HTMLElement, language: string | undefined) {
  if (language) wrapper.dataset.language = language
  else delete wrapper.dataset.language

  if (!document.body.hasAttribute("data-new-layout")) {
    delete wrapper.dataset.codeKind
    return
  }

  const kind = codeKind(language)
  if (kind) wrapper.dataset.codeKind = kind
  else delete wrapper.dataset.codeKind
}

function ensureCodeWrapper(block: HTMLPreElement, labels: CopyLabels) {
  const parent = block.parentElement
  if (!parent) return
  const wrapped = parent.getAttribute("data-component") === "markdown-code"
  if (!wrapped) {
    const wrapper = document.createElement("div")
    wrapper.setAttribute("data-component", "markdown-code")
    applyCodeMetadata(wrapper, codeLanguage(block))
    parent.replaceChild(wrapper, block)
    wrapper.appendChild(block)
    wrapper.appendChild(createCopyButton(labels))
    return
  }

  applyCodeMetadata(parent, codeLanguage(block))

  const buttons = Array.from(parent.querySelectorAll('[data-slot="markdown-copy-button"]')).filter(
    (el): el is HTMLButtonElement => el instanceof HTMLButtonElement,
  )

  if (buttons.length === 0) {
    parent.appendChild(createCopyButton(labels))
    return
  }

  for (const button of buttons.slice(1)) {
    disposeCopyButton(button)
    button.remove()
  }
}

function markCodeLinks(root: HTMLDivElement) {
  const codeNodes = Array.from(root.querySelectorAll(":not(pre) > code"))
  for (const code of codeNodes) {
    const href = codeUrl(code.textContent ?? "")
    const parentLink =
      code.parentElement instanceof HTMLAnchorElement && code.parentElement.classList.contains("external-link")
        ? code.parentElement
        : null
    // Explicit Markdown links own their target, even when the label is code.
    if (parentLink && !parentLink.hasAttribute("data-code-autolink")) continue

    if (!href) {
      if (parentLink) parentLink.replaceWith(code)
      continue
    }

    if (parentLink) {
      parentLink.href = href
      continue
    }

    const link = document.createElement("a")
    link.dataset.codeAutolink = ""
    link.href = href
    link.className = "external-link"
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    code.parentNode?.replaceChild(link, code)
    link.appendChild(code)
  }
}

function markInlineCode(root: HTMLDivElement) {
  const codeNodes = Array.from(root.querySelectorAll(":not(pre) > code"))
  for (const code of codeNodes) {
    if (!(code instanceof HTMLElement)) continue
    delete code.dataset.inlineCodeKind
    const kind = inlineCodeKind(code.textContent ?? "")
    if (kind) code.dataset.inlineCodeKind = kind
  }
}

function decorate(root: HTMLDivElement, labels: CopyLabels) {
  root.querySelectorAll("table").forEach((table) => {
    if (table.parentElement?.hasAttribute("data-markdown-table")) return
    const viewport = document.createElement("div")
    viewport.setAttribute("data-markdown-table", "")
    table.replaceWith(viewport)
    viewport.appendChild(table)
  })
  const blocks = Array.from(root.querySelectorAll("pre"))
  for (const block of blocks) {
    ensureCodeWrapper(block, labels)
  }
  if (!document.body.hasAttribute("data-new-layout")) return
  markInlineCode(root)
  markCodeLinks(root)
}

function decorateRankedTableItems(root: HTMLDivElement) {
  root.querySelectorAll("td").forEach((cell) => {
    const text = cell.textContent ?? ""
    const markers = [...text.matchAll(/(?:^|\s)([①-⑳])\s*/gu)]
    // Only an explicit sequence starting at one is a list. Other circled
    // characters, including examples in code, keep their original meaning.
    if (markers.length < 2 || text.slice(0, markers[0].index).trim()) return
    if (markers.some((marker, index) => marker[1].codePointAt(0)! !== 0x2460 + index)) return
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
    const nodes: { node: Text; start: number; end: number }[] = []
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      const start = nodes.at(-1)?.end ?? 0
      nodes.push({ node, start, end: start + node.length })
    }
    const position = (offset: number) => nodes.find((item) => offset <= item.end)!
    if (markers.some((marker) => position(marker.index + marker[0].indexOf(marker[1]) + 1).node.parentElement?.closest("code, pre")))
      return
    const list = document.createElement("ol")
    list.dataset.markdownRankedItems = ""
    markers.forEach((marker, index) => {
      const startOffset = marker.index + marker[0].length
      const endOffset = markers[index + 1]?.index ?? text.length
      const start = position(startOffset)
      const end = position(endOffset)
      const range = document.createRange()
      range.setStart(start.node, startOffset - start.start)
      range.setEnd(end.node, endOffset - end.start)
      const item = document.createElement("li")
      item.appendChild(range.cloneContents())
      list.appendChild(item)
    })
    cell.replaceChildren(list)
  })
}

function decorateStatusSymbols(root: HTMLDivElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  for (const node of nodes) {
    if (node.parentElement?.closest("pre, code, a, button, svg, [data-markdown-resource]")) continue
    const matches = [...node.data.matchAll(/(^|\n)([ \t]*)(✅|✔|☑|❌|✖|⚠|❗|❕|🛑|⛔|🔴|🟡|🟢|🔵|🟠|🟣)\uFE0F?/gu)]
    if (!matches.length) continue
    const fragment = document.createDocumentFragment()
    let offset = 0
    for (const match of matches) {
      const start = match.index + match[1].length + match[2].length
      fragment.append(node.data.slice(offset, start))
      const symbol = node.data.slice(start, match.index + match[0].length)
      const marker = document.createElement("span")
      marker.dataset.webStatusSymbol = symbol
      marker.setAttribute("role", "img")
      marker.setAttribute("aria-label", symbol)
      const source = document.createElement("span")
      source.hidden = true
      source.textContent = symbol
      marker.appendChild(source)
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
      svg.setAttribute("viewBox", "0 0 16 16")
      svg.setAttribute("fill", "none")
      svg.setAttribute("stroke", "currentColor")
      svg.setAttribute("stroke-width", "1.1")
      svg.setAttribute("stroke-linecap", "round")
      svg.setAttribute("stroke-linejoin", "round")
      svg.setAttribute("aria-hidden", "true")
      const path = document.createElementNS(svg.namespaceURI, "path")
      path.setAttribute("d",
        /[✅✔☑]/u.test(symbol) ? "m3 8 3.5 3.5L13 5" :
        /[❌✖]/u.test(symbol) ? "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2m-2.2 3.8 4.4 4.4m0-4.4-4.4 4.4" :
        /[🛑⛔]/u.test(symbol) ? "M3.5 2h9l1.5 1.5v9L12.5 14h-9L2 12.5v-9Zm2 6h5" :
        /[🔴🟡🟢🔵🟠🟣]/u.test(symbol) ? "M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3" :
        "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2m0 2.5v4m0 2.5h.01",
      )
      svg.appendChild(path)
      marker.appendChild(svg)
      fragment.appendChild(marker)
      offset = match.index + match[0].length
    }
    fragment.append(node.data.slice(offset))
    node.replaceWith(fragment)
  }
}

function setupCodeCopy(root: HTMLDivElement, getLabels: () => CopyLabels) {
  const timeouts = new Map<HTMLElement, ReturnType<typeof setTimeout>>()

  const updateLabel = (button: HTMLElement) => {
    const labels = getLabels()
    const copied = button.getAttribute("data-copied") === "true"
    setCopyState(button, labels, copied)
  }

  const handleClick = async (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return

    const button = target.closest('[data-slot="markdown-copy-button"]')
    if (!(button instanceof HTMLElement)) return
    const code = button.closest('[data-component="markdown-code"]')?.querySelector("code")
    const content = code?.textContent ?? ""
    if (!content) return
    const clipboard = navigator?.clipboard
    if (!clipboard) return
    await clipboard.writeText(content)
    const labels = getLabels()
    setCopyState(button, labels, true)
    const existing = timeouts.get(button)
    if (existing) clearTimeout(existing)
    const timeout = setTimeout(() => setCopyState(button, labels, false), 2000)
    timeouts.set(button, timeout)
  }

  const buttons = Array.from(root.querySelectorAll('[data-slot="markdown-copy-button"]'))
  for (const button of buttons) {
    if (button instanceof HTMLElement) updateLabel(button)
  }

  root.addEventListener("click", handleClick)

  return () => {
    root.removeEventListener("click", handleClick)
    for (const timeout of timeouts.values()) {
      clearTimeout(timeout)
    }
    disposeCopyButtons(root)
  }
}

function initialResult(text: string, key: string | undefined, projection: Projection, owner: string): RenderResult {
  if (!text) return { text, blocks: [] }
  const base = key ?? checksum(text)
  if (base) {
    const blocks = projection.blocks.flatMap((block, index) => {
      if (block.mode === "code") return []
      const cacheKey = `${base}:${index}:${block.mode}`
      const cached = getCachedMarkdown(cacheKey)
      if (cached?.raw !== block.raw) return []
      return [{ key: `${owner}:${cacheKey}`, mode: block.mode, ...cached }]
    })
    if (blocks.length === projection.blocks.length) return { text, blocks }
  }
  return {
    text,
    blocks: [
      {
        key: "initial",
        mode: "full",
        raw: text,
        hash: checksum(text) ?? "",
        html: fallback(text),
      },
    ],
  }
}

export function Markdown(
  props: ComponentProps<"div"> & {
    text: string
    cacheKey?: string
    streaming?: boolean
    class?: string
    classList?: Record<string, boolean>
    transformHtml?: (html: string) => Promise<string>
    deferRendering?: boolean
  },
) {
  const [local, others] = splitProps(props, [
    "text",
    "cacheKey",
    "streaming",
    "class",
    "classList",
    "transformHtml",
    "deferRendering",
  ])
  const marked = useMarked()
  const i18n = useI18n()
  const dialog = useOptionalDialog()
  function previewImage(event: MouseEvent | KeyboardEvent) {
    if (!dialog || !(event.target instanceof HTMLImageElement) || !event.target.hasAttribute("data-preview-image")) return
    if (event instanceof KeyboardEvent && (!["Enter", " "].includes(event.key) || event.repeat)) return
    const images = Array.from(root()?.querySelectorAll<HTMLImageElement>("img[data-preview-image]") ?? [])
    const index = images.indexOf(event.target)
    if (index < 0) return
    event.preventDefault()
    event.stopPropagation()
    dialog.push(() => <ImagePreview images={images.map(image => ({ src: image.currentSrc || image.src, alt: image.alt }))} initialIndex={index} />)
  }
  const fileLink = useFileLink()
  const solidOwner = getOwner()
  const fileCards = new Map<HTMLElement, VoidFunction>()
  const [root, setRoot] = createSignal<HTMLDivElement>()
  const owner = createUniqueId()
  const activeCodeKeys = new Set<string>()
  const completedCode = new Map<string, Extract<RenderedBlock, { mode: "code" }>>()
  const [pendingLayout, setPendingLayout] = createSignal<RenderResult>()
  const projection = createMemo((previous: Projection | undefined) =>
    project(previous, local.text, local.streaming ?? false),
  )
  const [html] = createResource(
    () => {
      return {
        text: local.text,
        key: local.cacheKey,
        projection: projection(),
      }
    },
    async (src, previous): Promise<RenderResult> => {
      if (isServer)
        return {
          text: src.text,
          blocks: [
            {
              key: "server",
              mode: "full" as const,
              raw: src.text,
              hash: checksum(src.text) ?? "",
              html: fallback(src.text),
            },
          ],
        } satisfies RenderResult
      if (!src.text) return { text: src.text, blocks: [] } satisfies RenderResult

      const base = src.key ?? checksum(src.text)
      return Promise.all(
        src.projection.blocks.map(async (block, index) => {
          const key = base ? `${base}:${index}:${block.mode}` : undefined
          const blockKey = markdownBlockKey(owner, src.key, index, block.mode)
          const shown = previous.value?.blocks[index]
          if (!local.transformHtml && block.mode === "full" && shown?.mode === "full" && shown.key === blockKey && shown.raw === block.raw)
            return shown

          if (block.mode === "code") {
            const cached = completedCode.get(blockKey)
            if (block.complete && cached?.raw === block.raw) return cached
            const result = await code(block.src, block.language, blockKey, block.complete)
            const rendered = {
              key: blockKey,
              mode: block.mode,
              raw: block.raw,
              hash: String(block.raw.length),
              complete: !!block.complete,
              ...result,
            }
            if (block.complete) completedCode.set(blockKey, rendered)
            return rendered
          }

          if (key) {
            const cached = getCachedMarkdown(key)
            if (cached?.raw === block.raw) {
              touchCachedMarkdown(key, cached)
              return { key: blockKey, mode: block.mode, ...cached }
            }
          }

          const hash = checksum(block.raw)
          const mode = block.mode
          let completeHtml: string | undefined
          const layout =
            !local.streaming && !local.transformHtml && !local.deferRendering && src.projection.blocks.length === 1
              ? (html: string, complete: boolean) => {
                  const safe = sanitizeMarkdown(html)
                  if (complete) completeHtml = safe
                  setPendingLayout({
                    text: src.text,
                    blocks: [{ key: blockKey, mode, raw: block.raw, hash: complete ? hash ?? "" : `layout:${hash}`, html: safe }],
                  })
                }
              : undefined
          const parsed = await marked.parse(block.src, layout)
          const safe = completeHtml ?? sanitizeMarkdown(parsed)
          if (key && hash) touchCachedMarkdown(key, { raw: block.raw, hash, html: safe })
          return { key: blockKey, mode: block.mode, raw: block.raw, hash: hash ?? "", html: safe }
        }),
      )
        .then(
          async (blocks) =>
            ({
              text: src.text,
              blocks: local.transformHtml
                ? await Promise.all(
                    blocks.map(async (block) =>
                      block.mode === "code"
                        ? block
                        : {
                            ...block,
                            html: sanitizeMarkdown(await local.transformHtml!(block.html)),
                          },
                    ),
                  )
                : blocks,
            }) satisfies RenderResult,
        )
        .catch(
          () =>
            ({
              text: src.text,
              blocks: [
                {
                  key: base ?? "fallback",
                  mode: "full" as const,
                  raw: src.text,
                  hash: checksum(src.text) ?? "",
                  html: fallback(src.text),
                },
              ],
            }) satisfies RenderResult,
        )
    },
    {
      initialValue: initialResult(local.text, local.cacheKey, projection(), owner),
    },
  )

  let copyCleanup: (() => void) | undefined
  let copyLabels: CopyLabels | undefined
  let previousReferences: readonly string[] | undefined

  createEffect(() => {
    const container = root()
    const projected = projection()
    const pending = pendingLayout()
    const loading = html.loading
    const result = pending && pending.text === projected.text && loading ? pending : html.latest ?? html()
    if (pending && !loading) setPendingLayout(undefined)
    const content =
      local.text && !(local.deferRendering && html.loading)
        ? pendingBlocks(result, projected, local.cacheKey, owner)
        : []
    if (!container) return
    if (isServer) return
    if (content.length === 0) {
      disposeCopyButtons(container)
      container.innerHTML = ""
      return
    }

    const labels = {
      copy: i18n.t("ui.message.copy"),
      copied: i18n.t("ui.message.copied"),
    }
    const nextCodeKeys = new Set(content.filter((block) => block.mode === "code").map((block) => block.key))
    activeCodeKeys.forEach((key) => {
      if (!nextCodeKeys.has(key)) disposeCode(key)
    })
    activeCodeKeys.clear()
    nextCodeKeys.forEach((key) => activeCodeKeys.add(key))
    const changed = content.flatMap((block, index) => updateBlock(container, index, block, labels) ?? [])
    if (dialog) for (const block of changed) {
      block.querySelectorAll<HTMLImageElement>("img[src]").forEach(image => {
        if (image.closest("a, button, [contenteditable=true], [data-markdown-resource]")) return
        image.setAttribute("data-preview-image", "")
        image.setAttribute("role", "button")
        image.tabIndex = 0
        if (!image.alt) image.setAttribute("aria-label", i18n.t("ui.imagePreview.alt"))
      })
    }
    while (container.children.length > content.length) {
      const child = container.lastElementChild
      if (!child) break
      disposeCopyButtons(child)
      child.remove()
    }
    // The Web provider verifies bare file references before making them links.
    if (fileLink) {
      fileCards.forEach((dispose, node) => {
        if (container.contains(node)) return
        dispose()
        fileCards.delete(node)
      })
      const references = fileLink.references?.()
      const roots = references === previousReferences ? changed : Array.from(container.children)
      previousReferences = references
      for (const root of roots) {
        root.querySelectorAll<HTMLAnchorElement>("a[href], a[data-file-href]").forEach((link) => {
          if (link.closest("[data-markdown-resource]") || link.querySelector("img")) return
          const href = link.getAttribute("data-file-href") ?? link.getAttribute("href") ?? ""
          if (!fileLink.matches(href)) {
            // Sanitized local targets without a supported action are text, not dead links.
            if (link.hasAttribute("data-file-href") || (!/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith("#")))
              link.replaceWith(...link.childNodes)
            return
          }
          const title = link.textContent ?? ""
          const code = !!link.querySelector("code")
          // Full cards belong to standalone links. Keep prose, list descriptions and table cells inline.
          const block = link.closest("p, li, td, th, h1, h2, h3, h4, h5, h6")
          const inline =
            /^https?:\/\//i.test(href) || code ||
            !!link.closest("td, th, h1, h2, h3, h4, h5, h6") ||
            !block ||
            block.textContent?.trim() !== title.trim() ||
            block.querySelectorAll("a").length > 1
          const host = document.createElement("span")
          host.dataset.markdownResource = ""
          if (!inline) host.dataset.markdownFileCard = ""
          if (inline && !/^https?:\/\//i.test(href)) host.dataset.markdownFileLink = ""
          link.replaceWith(host)
          fileCards.set(
            host,
            runWithOwner(solidOwner, () => render(() => fileLink.render({ href, title, inline, code }), host))!,
          )
        })
        if (fileLink.renderCode) root.querySelectorAll<HTMLElement>(":not(pre) > code").forEach((code) => {
          if (code.closest("a, [data-markdown-resource]")) return
          const text = code.textContent ?? ""
          if (!fileLink.matchesCode?.(text, inlineCodeKind(text))) return
          const host = document.createElement("span")
          host.dataset.markdownResource = ""
          code.replaceWith(host)
          fileCards.set(host, runWithOwner(solidOwner, () => render(() => fileLink.renderCode!(text), host))!)
        })
        // An unordered list made only of file cards is an attachment group. Keep
        // ordinary lists, descriptions, nested content and numbered steps intact.
        root.querySelectorAll("ul").forEach((list) => {
          const items = Array.from(list.children)
          const standalone = items.every(item => item.matches(
            "li:has(> [data-markdown-file-card]:only-child), li:has(> p:only-child > [data-markdown-file-card]:only-child)",
          ))
          list.toggleAttribute("data-markdown-file-list", items.length > 0 && standalone)
          // A delivery list can also contain sibling file links separated by punctuation.
          // Drop only its markers; retain inline link controls and the mixed list's spacing.
          list.toggleAttribute("data-markdown-mixed-file-list", !standalone && !!list.querySelector("[data-markdown-file-card]") &&
            items.every(item => {
              const row = item.querySelector(":scope > p:only-child") ?? item
              return !!row.querySelector(":scope > [data-markdown-file-card], :scope > [data-markdown-file-link]") &&
                Array.from(row.childNodes).every(node => node instanceof Element
                  ? node.matches("[data-markdown-file-card], [data-markdown-file-link]")
                  : node.nodeType === Node.TEXT_NODE && /^[\s·•、,，;；|｜/／]*$/.test(node.textContent ?? ""))
            }))
        })
      }
    }
    if (labels.copy !== copyLabels?.copy || labels.copied !== copyLabels.copied) {
      container.querySelectorAll<HTMLElement>('[data-slot="markdown-copy-button"]')
        .forEach((button) => setCopyState(button, labels, button.dataset.copied === "true"))
      copyLabels = labels
    }
    if (!copyCleanup)
      copyCleanup = setupCodeCopy(container, () => ({
        copy: i18n.t("ui.message.copy"),
        copied: i18n.t("ui.message.copied"),
      }))
  })

  onCleanup(() => {
    if (copyCleanup) copyCleanup()
    fileCards.forEach((dispose) => dispose())
    fileCards.clear()
    activeCodeKeys.forEach(disposeCode)
    completedCode.clear()
  })

  return (
    <div
      data-component="markdown"
      aria-busy={local.deferRendering ? html.loading : undefined}
      classList={{
        ...local.classList,
        [local.class ?? ""]: !!local.class,
      }}
      ref={setRoot}
      onClick={previewImage}
      onKeyDown={previewImage}
      {...others}
    />
  )
}

function pendingBlocks(
  result: RenderResult | undefined,
  projection: Projection | undefined,
  cacheKey: string | undefined,
  owner: string,
) {
  if (!result) return []
  if (!projection || result.text === projection.text) return result.blocks
  const initial = result.blocks.length === 1 && result.blocks[0]?.key === "initial"
  return projection.blocks.map((block, index) => {
    const current = initial ? undefined : result.blocks[index]
    if (current && canReusePendingBlock(current, block)) return current
    // Keep the rendered paragraph or table until its updated HTML is ready;
    // replacing it with plain text for a frame changes the reader's scroll position.
    if (current?.mode === "live" && block.mode === "live" && block.raw.startsWith(current.raw)) return current
    const key = markdownBlockKey(owner, cacheKey, index, block.mode)
    if (block.mode !== "code")
      return { key, mode: block.mode, raw: block.raw, hash: String(block.raw.length), html: fallback(block.src) }
    return {
      key,
      mode: block.mode,
      raw: block.raw,
      hash: String(block.raw.length),
      language: block.language ?? "text",
      complete: !!block.complete,
      stable: [],
      generation: 0,
      unstable: [[block.src, ""] as MarkdownToken],
    }
  })
}

function disposeCode(key: string) {
  disposeStreamingCode(key)
}

function updateBlock(container: HTMLDivElement, index: number, block: RenderedBlock, labels: CopyLabels) {
  const current = container.children[index]
  if (block.mode === "code") {
    updateCodeBlock(container, current, block, labels)
    return
  }
  if (
    current instanceof HTMLDivElement &&
    current.dataset.markdownKey === block.key &&
    current.dataset.markdownHash === block.hash
  )
    return

  const next = document.createElement("div")
  next.dataset.markdownBlock = ""
  next.dataset.markdownKey = block.key
  next.dataset.markdownHash = block.hash
  next.style.display = "contents"
  next.innerHTML = block.html
  decorate(next, labels)
  // Web status marks use the same neutral line icons as activity rows. The
  // original Markdown remains the source for copying, storage and the CLI.
  if (container.closest('[data-component="web-layout"]')) {
    // Skip per-node walks for ordinary prose and tables as they enter the viewport.
    // Check decoded text so HTML entities receive the same decorations.
    const text = next.textContent ?? ""
    if (/[✅✔☑❌✖⚠❗❕🛑⛔🔴🟡🟢🔵🟠🟣]/u.test(text)) decorateStatusSymbols(next)
    if (text.includes("①")) decorateRankedTableItems(next)
  }

  if (!(current instanceof HTMLDivElement)) {
    container.appendChild(next)
    return next
  }

  morphdom(current, next, {
    onBeforeElUpdated: (fromEl, toEl) => {
      if (
        fromEl instanceof HTMLElement &&
        toEl instanceof HTMLElement &&
        fromEl.getAttribute("data-slot") === "markdown-copy-button" &&
        toEl.getAttribute("data-slot") === "markdown-copy-button"
      ) {
        return false
      }
      if (fromEl.isEqualNode(toEl)) return false
      return true
    },
    onBeforeNodeDiscarded: (node) => {
      if (node instanceof Element) disposeCopyButtons(node)
      return true
    },
  })
  // Nodes adopted by morphdom have left this tree; dispose only the unused Solid roots.
  disposeCopyButtons(next)
  return current
}

function updateCodeBlock(
  container: HTMLDivElement,
  current: Element | undefined,
  block: Extract<RenderedBlock, { mode: "code" }>,
  labels: CopyLabels,
) {
  const existing = current instanceof HTMLDivElement && current.dataset.markdownKey === block.key ? current : undefined
  const next = existing ?? document.createElement("div")
  next.dataset.markdownBlock = ""
  next.dataset.markdownKey = block.key
  next.dataset.markdownHash = block.hash
  next.dataset.markdownComplete = block.complete ? "true" : "false"
  next.style.display = "contents"

  const code = existing?.querySelector("code")
  if (code instanceof HTMLElement) {
    const wrapper = code.closest('[data-component="markdown-code"]')
    if (wrapper instanceof HTMLElement) applyCodeMetadata(wrapper, block.language)
    code.className = `language-${block.language}`
    const previous = renderedCodeTokens.get(next)
    const reset = shouldResetCodeTokens(previous, {
      language: block.language,
      generation: block.generation,
      stableCount: block.stable.length,
      raw: block.raw,
    })
    const stableCount = reset ? 0 : previous!.stableCount
    const tail = [...block.stable.slice(stableCount), ...block.unstable]
    const prior = reset ? [] : previous!.unstable
    const prefix = prior.findIndex((token, index) => !sameToken(token, tail[index]))
    const keep = stableCount + (prefix < 0 ? Math.min(prior.length, tail.length) : prefix)
    while (code.children.length > keep) code.lastElementChild?.remove()
    tail
      .slice(keep - stableCount)
      .map(createTokenSpan)
      .forEach((span) => code.appendChild(span))
    renderedCodeTokens.set(next, {
      language: block.language,
      generation: block.generation,
      stableCount: block.stable.length,
      unstable: block.unstable,
      raw: block.raw,
    })
    return
  }

  const wrapper = document.createElement("div")
  wrapper.setAttribute("data-component", "markdown-code")
  applyCodeMetadata(wrapper, block.language)
  const pre = document.createElement("pre")
  pre.className = "shiki Stodex"
  const codeElement = document.createElement("code")
  codeElement.className = `language-${block.language}`
  ;[...block.stable, ...block.unstable].map(createTokenSpan).forEach((span) => codeElement.appendChild(span))
  pre.appendChild(codeElement)
  wrapper.appendChild(pre)
  wrapper.appendChild(createCopyButton(labels))
  next.appendChild(wrapper)
  renderedCodeTokens.set(next, {
    language: block.language,
    generation: block.generation,
    stableCount: block.stable.length,
    unstable: block.unstable,
    raw: block.raw,
  })
  if (current) {
    disposeCopyButtons(current)
    current.replaceWith(next)
    return
  }
  container.appendChild(next)
}

function sameToken(left: MarkdownToken, right: MarkdownToken | undefined) {
  return !!right && left[0] === right[0] && left[1] === right[1]
}

function createTokenSpan(token: MarkdownToken) {
  const span = document.createElement("span")
  span.setAttribute("style", token[1])
  span.textContent = token[0]
  return span
}
