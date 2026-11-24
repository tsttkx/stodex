import { markdownAlignment, renderedMarkdownText } from "./library-markdown-edit"
import { libraryPageBlockStyle } from "./library-page-formats"

export type MarkdownFormat = "bold" | "italic" | "code" | "link" | "paragraph" | "heading1" | "heading2" | "heading3" | "orderedList" | "bulletList" | "taskList"

// Locate the range in rendered text, including the renderer's synthetic paragraph
// breaks, before translating its two ends into offsets in the original Markdown.
export function markdownSourceRange(root: Element, range: Range, source: string) {
  const clone = root.cloneNode(true)
  const locate = (node: Node) => {
    const path: number[] = []
    for (let current = node; current !== root; current = current.parentNode!) {
      if (!current.parentNode) return
      path.unshift(Array.from<Node>(current.parentNode.childNodes).indexOf(current))
    }
    return path.reduce((parent, index) => parent.childNodes[index], clone)
  }
  const start = locate(range.startContainer)
  const end = locate(range.endContainer)
  if (!start || !end) return
  const mark = "\uE000" + crypto.randomUUID() + "\uE001"
  const probe = document.createRange()
  probe.setStart(start, range.startOffset)
  probe.setEnd(end, range.endOffset)
  const finish = probe.cloneRange()
  finish.collapse(false)
  finish.insertNode(document.createTextNode(mark))
  probe.collapse(true)
  probe.insertNode(document.createTextNode(mark))
  const visible = renderedMarkdownText(root)
  const marked = renderedMarkdownText(clone)
  const first = marked.indexOf(mark)
  const last = marked.lastIndexOf(mark) - mark.length
  const runs = markdownAlignment(source, visible) ?? []
  const left = runs.find((run) => run.visible <= first && run.end > first)
  const right = runs.find((run) => run.visible < last && run.end >= last)
  if (!left || !right || last <= first) return
  return { start: left.original + first - left.visible, end: right.original + last - right.visible }
}

export function selectedMarkdownStyle(range: Range) {
  const anchor = range.commonAncestorContainer
  const element = anchor instanceof Element ? anchor : anchor.parentElement
  return { bold: !!element?.closest("strong,b"), italic: !!element?.closest("em,i"), code: !!element?.closest("code"),
    link: element?.closest("a")?.getAttribute("href") ?? "",
    inCodeBlock: !!element?.closest("pre"), inTable: !!element?.closest("table"), block: libraryPageBlockStyle(element ?? null) }
}

// Fenced text has no inline Markdown. Lift only the touched lines into prose,
// keeping the opening info string and original line endings on the remaining code.
export function formatFencedMarkdownRange(source: string, start: number, end: number, format: MarkdownFormat, url = "") {
  const lines = Array.from(source.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)).filter(line => line[0].length)
  let opening: { at: number; body: number; marker: string; last: string; newline: string } | undefined
  for (const [index, line] of lines.entries()) {
    const raw = line[0]
    const ending = raw.match(/(?:\r\n|\n|\r)$/)?.[0] ?? ""
    const value = raw.slice(0, raw.length - ending.length)
    const marker = /^(\uFEFF? {0,3})(\x60{3,}|~{3,})(.*)$/.exec(value)
    if (!opening) {
      if (marker && ending && !(marker[2][0] === "\x60" && marker[3].includes("\x60"))) {
        opening = { at: line.index + Number(value.startsWith("\uFEFF")), body: line.index + raw.length,
          marker: marker[2], last: marker[1].replace("\uFEFF", "") + marker[2], newline: ending }
      }
      continue
    }
    const closes = marker && marker[2][0] === opening.marker[0] && marker[2].length >= opening.marker.length && !marker[3].trim()
    if (!closes && index !== lines.length - 1) continue
    const bodyEnd = closes ? line.index : source.length
    if (start >= opening.body && end <= bodyEnd && end > start) {
      const touched = lines.filter(part => part.index < end && part.index + part[0].length > start)
      const first = touched[0].index
      const last = touched[touched.length - 1].index + touched[touched.length - 1][0].length
      const escape = (part: string) => part.replace(/([\\\x60*_[\]{}()#+.!|>~<&-])/g, "\\$1")
      const inline = format === "bold" || format === "italic" || format === "link" || format === "code"
      let number = 0
      const converted: string[] = []
      for (const part of touched) {
        const text = part[0].replace(/[\r\n]+$/, "")
        const from = Math.min(text.length, Math.max(0, start - part.index))
        const to = Math.min(text.length, end - part.index)
        const selected = text.slice(from, to)
        const plain = format === "code" ? selected : escape(selected)
        const marked = !inline || !selected.trim() ? plain : formatMarkdownRange(plain, 0, plain.length, format, url)
        if (marked === undefined) return
        const prefix = !text.trim() ? "" : format.startsWith("heading") ? "#".repeat(Number(format.slice(-1))) + " " :
          format === "orderedList" ? ++number + ". " : format === "bulletList" ? "- " : format === "taskList" ? "- [ ] " : ""
        const content = inline ? escape(text.slice(0, from)) + marked + escape(text.slice(to)) : escape(text)
        converted.push(prefix + content.replace(/^[ \t]+/, whitespace => whitespace.replace(/ /g, "&#32;").replace(/\t/g, "&#9;")) + part[0].slice(text.length))
      }
      const head = first > opening.body ? source.slice(0, first) + (closes ? value : opening.last) + opening.newline : source.slice(0, opening.at)
      const tail = last < bodyEnd ? source.slice(opening.at, opening.body) + source.slice(last) : source.slice(closes ? line.index + raw.length : bodyEnd)
      const before = first === opening.body && /\S[^\r\n]*(?:\r\n|\n|\r)$/.test(head) ? opening.newline : ""
      const after = last >= bodyEnd && /^[^\r\n]/.test(tail) ? opening.newline : ""
      return head + before + converted.join("") + after + tail
    }
    opening = undefined
  }
}

export function formatMarkdownRange(source: string, start: number, end: number, format: MarkdownFormat, url = "",
  enclosing?: { start: number; end: number }) {
  const text = source.slice(start, end)
  const left = source.slice(0, start)
  const right = source.slice(end)
  if (["bold", "italic", "code"].includes(format)) {
    if (enclosing) {
      const before = source.slice(0, enclosing.start)
      const after = source.slice(enclosing.end)
      const delimiter = (format === "code" ? /(\x60+)$/ : format === "bold" ? /(\*\*|__)$/ : /([*_])$/).exec(before)?.[1]
      if (!delimiter || !after.startsWith(delimiter)) return
      const prefix = source.slice(enclosing.start, start)
      const suffix = source.slice(end, enclosing.end)
      const wrap = (value: string) => value.trim() ? value.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_m, l, body, r) => l + delimiter + body + delimiter + r) : value
      return before.slice(0, -delimiter.length) + wrap(prefix) + text + wrap(suffix) + after.slice(delimiter.length)
    }
    const ticks = (text.match(/\x60+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0)
    const delimiter = format === "bold" ? "**" : format === "italic" ? "*" : "\x60".repeat(ticks + 1)
    const wrap = (part: string) => part.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_m, leading, body: string, trailing) => {
      const pad = format === "code" && (body.startsWith("\x60") || body.endsWith("\x60")) ? " " : ""
      return body ? leading + delimiter + pad + body + pad + delimiter + trailing : part
    })
    return left + text.split(/(\r?\n\s*\r?\n)/).map((part) => part.trim() ? wrap(part) : part).join("") + right
  }
  if (format === "link") {
    if (!url || /[\u0000-\u001f<>]/.test(url) || (/^[a-z][\w+.-]*:/i.test(url) && !/^(https?:|mailto:)/i.test(url))) return
    const destination = "<" + url.replace(/\\/g, "%5C") + ">"
    if (enclosing) {
      const tail = source.slice(enclosing.end)
      const existing = /^\]\((?:<[^>]*>|(?:[^()\\]|\\.|\([^()]*\))*)\)/.exec(tail)
      if (!existing || source[enclosing.start - 1] !== "[") return
      return source.slice(0, enclosing.end) + "](" + destination + ")" + tail.slice(existing[0].length)
    }
    return left + "[" + text + "](" + destination + ")" + right
  }
  const first = Math.max(left.lastIndexOf("\n"), left.lastIndexOf("\r")) + 1 + (start >= 1 && source.startsWith("\uFEFF") && !/[\r\n]/.test(left) ? 1 : 0)
  const following = right.search(/[\r\n]/)
  const last = following < 0 ? source.length : end + following
  let number = 0
  const lines = source.slice(first, last).split(/(\r\n|\n|\r)/)
  const formatted = lines.map((line, index) => {
    if (index % 2 || !line.trim()) return line
    const match = /^([ \t]*)(?:(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?))?(.*)$/.exec(line)!
    const prefix = format.startsWith("heading") ? "#".repeat(Number(format.slice(-1))) + " " :
      format === "orderedList" ? ++number + ". " : format === "bulletList" ? "- " : format === "taskList" ? "- [ ] " : ""
    return match[1] + prefix + match[2]
  })
  return source.slice(0, first) + formatted.join("") + source.slice(last)
}
