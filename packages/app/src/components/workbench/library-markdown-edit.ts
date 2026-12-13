import { diffChars } from "diff"

const lineEnding = /\r\n|\n|\r/g

export type PendingMarkdownEdit = { text: string; source: string; confirmed?: string }

// The source editor can change unrelated lines, or undo a paste before autosave.
// Only accept a new copy of the entire edit, or an explicitly reviewed revision.
export function markdownEditPending(edit: PendingMarkdownEdit | undefined, draft: string) {
  if (!edit || edit.confirmed === draft) return false
  if (draft === edit.source) return true
  const text = edit.text.replace(lineEnding, "\n")
  if (!text.trim()) return true
  return edit.source.replace(lineEnding, "\n").includes(text) || !draft.replace(lineEnding, "\n").includes(text)
}

export function retainMarkdownLineEndings(previous: string, edited: string) {
  const endings = previous.match(lineEnding) ?? []
  const standard = endings[0] ?? "\n"
  if (endings.every((ending) => ending === standard)) return edited.replace(lineEnding, standard)
  const changes = diffChars(previous.replace(lineEnding, "\n"), edited.replace(lineEnding, "\n"))
  let line = 0
  return changes.map((change) => {
    if (change.removed) {
      line += (change.value.match(/\n/g) ?? []).length
      return ""
    }
    if (change.added) return change.value.replace(/\n/g, standard)
    return change.value.replace(/\n/g, () => endings[line++] ?? standard)
  }).join("")
}

export function markdownAlignment(source: string, before: string) {
  // Only edit character ranges that correspond to a continuous run of source text.
  // The renderer can combine multiple Markdown tokens into one visible run.
  const alignment = diffChars(source, before, { timeout: 150 })
  let original = 0
  let visible = 0
  return alignment?.flatMap((change) => {
    const start = { original, visible }
    if (!change.added) original += change.value.length
    if (!change.removed) visible += change.value.length
    return change.added || change.removed ? [] : [{ ...start, end: visible }]
  })
}

export function updateRenderedMarkdown(source: string, before: string, after: string, ranges: ReturnType<typeof markdownAlignment>) {
  if (before === after) return source
  const changes = diffChars(before, after, { timeout: 60 })
  if (!ranges || !changes) return
  const edits: { start: number; end: number; text: string }[] = []
  const newline = source.match(/\r\n|\n|\r/)?.[0] ?? "\n"
  let cursor = 0
  for (let index = 0; index < changes.length; index++) {
    const change = changes[index]
    if (!change.added && !change.removed) {
      cursor += change.value.length
      continue
    }
    const end = cursor + (change.removed ? change.value.length : 0)
    const addition = change.removed && changes[index + 1]?.added ? changes[++index].value : change.added ? change.value : ""
    const inserted = addition.replace(/(?<!\n)\n(?!\n)/g, "  \n").replace(lineEnding, newline)
    const range = ranges.find((range) => range.visible <= cursor && end <= range.end)
    const start = range && range.original + cursor - range.visible
    if (start === undefined) {
      if (before || source.replace(/^\uFEFF/, "")) return
      return source + inserted
    }
    edits.push({ start, end: start + end - cursor, text: inserted })
    cursor = end
  }
  return edits.reduceRight((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), source)
}

export function renderedMarkdownText(root: Node) {
  const read = (node: Node, verbatim: boolean): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ""
      if (!verbatim && /^\s*$/.test(text) && text.includes("\n")) return ""
      return text.replaceAll("\u00a0", " ")
    }
    if (node instanceof Element) {
      if (node.matches("br")) return "\n"
      if (node.matches("button, [data-slot='markdown-copy-button'], [aria-hidden='true'], .katex-mathml")) return ""
      if (node.matches('[data-component="markdown-code"]')) {
        const code = node.querySelector("pre")
        return code ? read(code, true) : ""
      }
      const body = Array.from(node.childNodes, (child) => read(child, verbatim || node.matches("pre"))).join("")
      if (node.matches("td, th")) return `\n${body.trim()}\n`
      if (node.matches("p, div:not([data-markdown-block]), h1, h2, h3, h4, h5, h6, li, pre, blockquote")) {
        return `\n\n${body.trimEnd()}\n\n`
      }
      return body
    }
    return Array.from(node.childNodes, (child) => read(child, verbatim)).join("")
  }
  return read(root, false).trim().replace(/\n{3,}/g, "\n\n").replace(/ +\n/g, "\n")
}
