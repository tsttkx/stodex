export const libraryPageBlockStyles = [
  { id: "paragraph", label: "libraryParagraph" },
  { id: "heading1", label: "libraryBlockHeading1" },
  { id: "heading2", label: "libraryBlockHeading2" },
  { id: "heading3", label: "libraryBlockHeading3" },
  { id: "orderedList", label: "libraryOrderedList" },
  { id: "bulletList", label: "libraryBlockBulletList" },
  { id: "taskList", label: "libraryBlockTaskList" },
  { id: "quote", label: "libraryQuote" },
  { id: "codeBlock", label: "libraryCode" },
] as const

export type LibraryPageBlockStyle = (typeof libraryPageBlockStyles)[number]["id"]

const blockTags = {
  paragraph: "p",
  heading1: "h1",
  heading2: "h2",
  heading3: "h3",
  quote: "blockquote",
  codeBlock: "pre",
} as const

const tagStyles = {
  H1: "heading1",
  H2: "heading2",
  H3: "heading3",
  BLOCKQUOTE: "quote",
  PRE: "codeBlock",
} as const

function boundaryElement(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
}

function taskMarker(item: Element) {
  return item.querySelector<HTMLInputElement>(':scope > input[type="checkbox"]')
}

export function libraryPageBlockStyle(startElement: Element | null): LibraryPageBlockStyle {
  const block = startElement?.closest("li, h1, h2, h3, blockquote, pre")
  if (!block) return "paragraph"
  if (block.tagName === "LI") {
    if (taskMarker(block)) return "taskList"
    return block.parentElement?.tagName === "OL" ? "orderedList" : "bulletList"
  }
  return tagStyles[block.tagName as keyof typeof tagStyles] ?? "paragraph"
}

function selectedListItems(editor: HTMLElement, range: Range): Element[] {
  if (range.collapsed) {
    const item = boundaryElement(range.startContainer)?.closest("li")
    return item && editor.contains(item) ? [item] : []
  }
  return Array.from(editor.querySelectorAll("li")).filter((item) =>
    range.intersectsNode(item) && Array.from(item.childNodes).some((child) => {
      if (child instanceof Element && child.matches("ol, ul, input")) return false
      if (child === range.startContainer && range.startOffset === child.textContent?.length) return false
      if (child === range.endContainer && range.endOffset === 0) return false
      return range.intersectsNode(child)
    }),
  )
}

function keepSelection(selection: Selection, editor: HTMLElement, change: () => void) {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  change()
  if (anchorNode && focusNode && editor.contains(anchorNode) && editor.contains(focusNode))
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
}

export function applyLibraryPageBlockStyle(editor: HTMLElement, style: LibraryPageBlockStyle): boolean {
  const doc = editor.ownerDocument
  const selection = doc.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
  if (!selection || !range || !editor.contains(range.commonAncestorContainer)) return false

  const startList = boundaryElement(range.startContainer)?.closest("ol, ul")
  const endList = boundaryElement(range.endContainer)?.closest("ol, ul")
  const sameList = startList === endList && startList && editor.contains(startList) ? startList : undefined
  if (style === "orderedList" || style === "bulletList" || style === "taskList") {
    const tag = style === "orderedList" ? "OL" : "UL"
    const wasEmpty = !editor.hasChildNodes()
    // Invoking the native list command again would unwrap the selected items.
    if (sameList?.tagName !== tag && !doc.execCommand(tag === "OL" ? "insertOrderedList" : "insertUnorderedList")) return false
    if (!selection.rangeCount) return false
    // Chromium can leave the caret on the editor root after creating the first list item.
    const initialItem = wasEmpty ? editor.querySelector(":scope > :is(ul, ol) > li:first-child") : null
    const items = initialItem ? [initialItem] : selectedListItems(editor, selection.getRangeAt(0))
    keepSelection(selection, editor, () => new Set(items.map((item) => item.parentElement)).forEach((list) => {
      const paragraph = list?.parentElement
      // Chromium can put a generated list inside a paragraph, which reparses differently on reload.
      if (list && paragraph?.tagName === "P" && paragraph.childNodes.length === 1) paragraph.replaceWith(list)
    }))
    items.forEach((item) => {
      const checkbox = taskMarker(item)
      if (style !== "taskList") return checkbox?.remove()
      if (checkbox) return
      const input = doc.createElement("input")
      input.type = "checkbox"
      item.prepend(input, " ")
    })
    if (initialItem) selection.collapse(initialItem, initialItem.childNodes.length - Number(initialItem.lastChild?.nodeName === "BR"))
    return true
  }

  const items = selectedListItems(editor, range)
  const startQuote = boundaryElement(range.startContainer)?.closest("blockquote")
  const endQuote = boundaryElement(range.endContainer)?.closest("blockquote")
  if (!items.length && style === "quote" && startQuote && startQuote === endQuote) return true
  const quoted = style !== "quote" && Array.from(editor.querySelectorAll("blockquote")).some((quote) => range.intersectsNode(quote))
  if (items.length || quoted) {
    // Track the selected markers across the browser's outdent, which can clone a list item's contents.
    const marker = "data-page-format-task"
    items.forEach((item) => taskMarker(item)?.setAttribute(marker, ""))
    const existingBreaks = new Set(editor.querySelectorAll(":scope > br"))
    const outdented = doc.execCommand("outdent")
    for (let parent = sameList?.parentElement?.closest("ol, ul"); outdented && parent && editor.contains(parent);
      parent = parent.parentElement?.closest("ol, ul") ?? null) {
      if (!selection.rangeCount || !selectedListItems(editor, selection.getRangeAt(0)).length) break
      if (!doc.execCommand("outdent")) break
    }
    editor.querySelectorAll(`input[${marker}]`).forEach((input) => {
      input.removeAttribute(marker)
      if (outdented && !input.closest("li")) input.remove()
    })
    if (!outdented) return false
    keepSelection(selection, editor, () => {
      // Outdent produces bare lines ending in BR. Give each line a block so headings stay separate.
      editor.querySelectorAll(":scope > br").forEach((line) => {
        if (existingBreaks.has(line)) return
        const paragraph = doc.createElement("p")
        line.before(paragraph)
        while (paragraph.previousSibling &&
          !(paragraph.previousSibling instanceof Element && !paragraph.previousSibling.matches("a, b, code, del, em, i, img, s, span, strong, u, sup, sub, mark, kbd"))) {
          paragraph.prepend(paragraph.previousSibling)
        }
        if (!paragraph.hasChildNodes()) paragraph.append(doc.createElement("br"))
        line.remove()
      })
    })
  }
  const tag = blockTags[style]
  if (tag.startsWith("h") && selection.rangeCount && !selection.isCollapsed) {
    const active = selection.getRangeAt(0)
    const blocks = Array.from(editor.children).filter((block) =>
      block.matches("p, h1, h2, h3") && active.intersectsNode(block) &&
      (block !== active.endContainer || active.endOffset !== 0),
    )
    if (blocks.length > 1) {
      // formatBlock combines selected lines into one heading with soft line breaks.
      keepSelection(selection, editor, () => blocks.forEach((block) => {
        if (block.localName === tag) return
        const heading = doc.createElement(tag)
        for (const attribute of block.attributes) heading.setAttribute(attribute.name, attribute.value)
        heading.append(...block.childNodes)
        block.replaceWith(heading)
      }))
      return true
    }
  }
  return doc.execCommand("formatBlock", false, tag)
}
