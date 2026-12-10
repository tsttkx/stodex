import path from "node:path"
import { lstat } from "node:fs/promises"
import type { Workbench } from "@stodex-ai/schema/workbench"

const textExtensions = /\.(?:txt|md|mdx|markdown|srt|vtt|ass|ssa|csv|tsv|json|jsonc|yaml|yml|xml|html|htm|log|js|ts|py|css)$/i
const normalize = (text: string) => text.normalize("NFKC").toLowerCase()
const cached = new Map<string, { signature: string; content: string }>()

export async function searchLibraryItem(root: string, item: Workbench.Item, query: string): Promise<Workbench.Summary["searchMatch"]> {
  const term = normalize(query.trim())
  if (!term) return
  for (const [field, text] of [["title", item.title], ["description", item.description], ["path", item.data.kind === "file" ? item.data.path : ""]] as const) {
    if (normalize(text).includes(term)) return { field, snippet: text.slice(0, 300) }
  }
  const content = item.data.kind === "page" ? item.data.content : item.data.kind === "file"
    ? await searchableFile(root, item.data.path) : undefined
  if (content === undefined) return
  const lines = content.split(/\r?\n/)
  const line = lines.findIndex(value => normalize(value).includes(term))
  if (line < 0) return
  // Match normalized text while preserving the original spelling and punctuation in the snippet.
  const value = lines[line]!
  const offset = normalize(value).indexOf(term)
  let folded = 0
  let position = 0
  for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
    position = part.index
    folded += normalize(part.segment).length
    if (folded > offset) break
  }
  const start = Math.max(0, position - 70)
  return { field: "content", line: line + 1, snippet: (start ? "…" : "") + value.slice(start, start + 260) + (start + 260 < value.length ? "…" : "") }
}

async function searchableFile(root: string, relative: string) {
  if (!textExtensions.test(relative) && !/\.docx$/i.test(relative)) return
  const target = path.resolve(root, relative)
  const { checkPath } = await import("./store")
  // Search must not grant access to a linked or out-of-project file.
  await checkPath(root, target)
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info?.isFile() || info.size > 20 * 1024 * 1024) return
  const signature = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
  const previous = cached.get(target)
  if (previous?.signature === signature) {
    cached.delete(target)
    cached.set(target, previous)
    return previous.content
  }
  cached.delete(target)
  const remember = (content: string | undefined) => {
    if (content === undefined || content.length > 2 * 1024 * 1024) return content
    cached.set(target, { signature, content })
    let chars = [...cached.values()].reduce((sum, value) => sum + value.content.length, 0)
    while (cached.size > 200 || chars > 12 * 1024 * 1024) {
      const key = cached.keys().next().value!
      chars -= cached.get(key)!.content.length
      cached.delete(key)
    }
    return content
  }
  if (textExtensions.test(relative)) {
    const bytes = await Bun.file(target).bytes()
    const content = bytes[0] === 0xff && bytes[1] === 0xfe
      ? new TextDecoder("utf-16le").decode(bytes) : new TextDecoder().decode(bytes)
    return remember(content.includes("\0") ? undefined : content)
  }
  const { ZipReader, BlobReader, TextWriter } = await import("@zip.js/zip.js")
  const reader = new ZipReader(new BlobReader(Bun.file(target)))
  try {
    const entry = (await reader.getEntries()).find(entry => entry.filename === "word/document.xml")
    if (!entry?.getData || entry.directory || entry.uncompressedSize > 8 * 1024 * 1024) return
    const xml = await entry.getData(new TextWriter())
    return remember(xml.replace(/<\/w:p\s*>/g, "\n").replace(/<w:(?:tab|br)\b[^>]*\/>/g, " ")
      .replace(/<[^>]*>/g, "").replace(/&(lt|gt|amp|quot|apos);/g, (_, entity: string) =>
        ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" })[entity] ?? _))
  } catch {
    // A damaged/unsupported Word file must not make every library search fail.
    return remember("")
  } finally {
    await reader.close()
  }
}
