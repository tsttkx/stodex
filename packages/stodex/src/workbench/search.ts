import path from "node:path"
import type { Stats } from "node:fs"
import { Workbench } from "@stodex-ai/schema/workbench"
import { hasSearchableBody, isMediaType, markdownBody, normalizeSearch, pageBody, textExtensions, type IndexFilter } from "./search-index"

let fileStore: Promise<typeof import("./store")> | undefined
const cached = new Map<string, { root: string; signature: string; content: string; folded: string }>()
let cachedChars = 0
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export async function searchLibraryItem(root: string, item: Workbench.Item, query: string): Promise<Workbench.Summary["searchMatch"]> {
  return librarySearch(root, query)(item)
}

export function librarySearch(
  root: string,
  query: string,
  checks = new Map<string, Promise<Stats | undefined>>(),
  filter?: IndexFilter,
  signal?: AbortSignal,
) {
  const term = filter?.term ?? normalizeSearch(query.trim())
  const readers = new Array<Promise<void> | undefined>(8)
  return async (item: Workbench.Item, bodyOnly = false): Promise<Workbench.Summary["searchMatch"]> => {
    if (!term) return
    if (!bodyOnly) {
      for (const [field, text] of [["title", item.title], ["description", item.description], ["path", item.data.kind === "file" ? item.data.path : ""]] as const) {
        if (normalizeSearch(text).includes(term)) return { field, snippet: text.slice(0, 300) }
      }
    }
    if (term.includes("\n")) return
    if (item.data.kind === "file") {
      const index = await searchableFile(root, item.id, item.data.path, checks, readers, filter, signal)
      if (index) return snippet(index, term)
    }
    if (item.data.kind !== "page") return
    return snippet(pageBody(item.data), term)
  }
}

function snippet(index: { content: string; folded: string }, term: string): Workbench.Summary["searchMatch"] {
  // A miss needs no line splitting or grapheme iteration. NFKC preserves line breaks.
  const match = index.folded.indexOf(term)
  if (match === -1) return
  let line = 1
  let source = 0
  let start = 0
  for (let next = index.folded.indexOf("\n"); next !== -1 && next < match; next = index.folded.indexOf("\n", start)) {
    line++
    start = next + 1
    source = index.content.indexOf("\n", source) + 1
  }
  const end = index.content.indexOf("\n", source)
  const value = index.content.slice(source, end === -1 ? undefined : end).replace(/\r$/, "")
  // Match normalized text while preserving the original spelling and punctuation in the snippet.
  const offset = match - start
  let position = offset
  if (value.length > 70 && normalizeSearch(value.slice(0, offset)).length !== offset) {
    let folded = 0
    for (const part of segmenter.segment(value)) {
      position = part.index
      folded += normalizeSearch(part.segment).length
      if (folded > offset) break
    }
  }
  const from = Math.max(0, position - 70)
  return { field: "content", line, snippet: (from ? "…" : "") + value.slice(from, from + 260) + (from + 260 < value.length ? "…" : "") }
}

async function searchableFile(
  root: string,
  id: string,
  relative: string,
  checks: Map<string, Promise<Stats | undefined>>,
  readers: (Promise<void> | undefined)[],
  filter?: IndexFilter,
  signal?: AbortSignal,
) {
  if (!hasSearchableBody(relative)) return
  const target = path.resolve(root, relative)
  const { checkPath, currentIndexEntry, fileSignature } = await (fileStore ??= import("./store"))
  const previous = cached.get(target)
  if (previous?.root === root && await currentIndexEntry(root, target, previous.signature, checks) && cached.get(target) === previous) {
    cached.delete(target)
    cached.set(target, previous)
    filter?.recordBody(id, target, previous.signature, previous.folded)
    return previous
  }
  if (previous && cached.get(target) === previous) {
    cached.delete(target)
    cachedChars -= previous.content.length
  }
  const skipped = filter?.skipBody(id, target)
  if (skipped && await currentIndexEntry(root, target, skipped, checks)) return
  const media = isMediaType(Workbench.libraryFileType(relative))
  const read = async (info: Stats | undefined) => {
    if (!info?.isFile() || info.size > (media ? Workbench.LibraryMediaMaxBytes : Workbench.LibraryDocumentMaxBytes)) return
    signal?.throwIfAborted()
    const signature = fileSignature(info)
    const body = await readBody(target, media, signal).catch(() => undefined)
    signal?.throwIfAborted()
    if (body?.text === undefined) return
    const content = body.text
    const entry = { root, signature, content, folded: normalizeSearch(content) }
    if (body.incomplete) return entry
    filter?.recordBody(id, target, signature, entry.folded)
    if (content.length > 2 * 1024 * 1024) return entry
    // Keep the text budget fixed. A 200-entry cache forced even
    // tiny files to be reopened on every full scan of a larger library.
    cachedChars += content.length - (cached.get(target)?.content.length ?? 0)
    cached.set(target, entry)
    while (cached.size > 4096 || cachedChars > 12 * 1024 * 1024) {
      const key = cached.keys().next().value!
      cachedChars -= cached.get(key)!.content.length
      cached.delete(key)
    }
    return entry
  }
  // Small text files can be read together. For compressed files, acquire a
  // reader before checking paths so we don't probe every ancestor twice.
  const plain = textExtensions.test(relative)
  const info = plain ? await checkPath(root, target, checks) : undefined
  if (plain && (!info || info.size <= 64 * 1024)) return read(info)
  const waiting = readers.shift()
  const pending = (async () => {
    if (waiting) await waiting
    signal?.throwIfAborted()
    // Never authorize an open with a path check from before a wait.
    const latest = waiting ? await checkPath(root, target) : info ?? await checkPath(root, target, checks)
    if (info && (!latest || fileSignature(info) !== fileSignature(latest))) return
    return read(latest)
  })()
  readers.push(pending.then(() => undefined, () => undefined))
  return pending
}

async function readBody(target: string, media: boolean, signal?: AbortSignal): Promise<{ text?: string; incomplete?: boolean }> {
  if (textExtensions.test(target)) {
    const bytes = await Bun.file(target).bytes()
    const content = bytes[0] === 0xff && bytes[1] === 0xfe
      ? new TextDecoder("utf-16le").decode(bytes) : new TextDecoder().decode(bytes)
    if (content.includes("\0")) return {}
    return { text: /\.(?:md|mdx|markdown)$/i.test(target) ? markdownBody(content) : content }
  }
  if (media) {
    const { mediaText } = await import("./search-media")
    return mediaText(target, signal)
  }
  const { documentText } = await import("./search-documents")
  return { text: await documentText(target, signal) }
}
