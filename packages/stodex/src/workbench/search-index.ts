import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { normalizeSearch } from "@stodex-ai/schema/library-search"

export { normalizeSearch }

const limit = 4096
const bytes = 512
const numberBytes = 128
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Tuple([
      Workbench.ID,
      Schema.String,
      Schema.Literals(["page", "file", "space", "folder"]),
      Schema.NullOr(Workbench.ID),
      Schema.NullOr(Workbench.LibraryFileType),
      Schema.Boolean,
      Schema.String,
      Schema.String,
    ])),
  ),
)

const pages = new WeakMap<Workbench.Data, { source: string; content: string; folded: string }>()

export function pageBody(data: Extract<Workbench.Data, { kind: "page" }>) {
  const previous = pages.get(data)
  if (previous?.source === data.content) return previous
  const content = markdownBody(data.content)
  const body = { source: data.content, content, folded: normalizeSearch(content) }
  pages.set(data, body)
  return body
}

// Only index visible Markdown text. Render one source line at a time so blank
// lines, hidden definitions and code blocks never shift the reported line number.
export function markdownBody(source: string) {
  let fence = ""
  return source.replace(/[^\n]+/g, (line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (!mark?.startsWith(fence) || mark !== line.trim()) return line
      fence = ""
      return ""
    }
    if (mark) {
      fence = mark
      return ""
    }
    if (!/[#*_`~\[<]/.test(line) || /^(?: {4}|\t)/.test(line)) return line
    return Bun.markdown.render(line, {
      text(text) {
        if (/^<img\b/i.test(text)) return /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(text)?.slice(1).join("") ?? ""
        if (/^<\/?a(?:\s|>)/i.test(text)) return ""
        return text
      },
    }).replace(/\n/g, "")
  })
}

export const textExtensions = /\.(?:txt|md|mdx|markdown|srt|vtt|ass|ssa|lrc|csv|tsv|json|jsonc|yaml|yml|xml|html|htm|log|js|ts|py|css)$/i
export const captionSuffix = /\.(?:srt|vtt|ass|ssa|lrc|(?:transcript|转写|字幕|歌词)\.(?:txt|md))$/i
export const isMediaType = (type?: Workbench.LibraryFileType) => type === "video" || type === "audio"
export const hasSearchableBody = (file: string) =>
  textExtensions.test(file) || /\.(?:docx|pdf|xlsx|pptx)$/i.test(file) || isMediaType(Workbench.libraryFileType(file))

// Hash overlapping pairs of UTF-16 units, without requiring a word tokenizer.
// Collisions only add candidates. Single-character queries use the exact search.
function positions(text: string, end: number) {
  const pair = (text.charCodeAt(end - 1) << 16) | text.charCodeAt(end)
  const bits = Math.imul(pair ^ (pair >>> 16), 0x9e3779b1)
  return [bits >>> 20, bits & 4095]
}

// Dates, exercises and spreadsheets commonly contain every pair of digits.
// Hash overlapping four-digit windows separately, including leading zeroes.
function numberPositions(text: string, visit: (bit: number) => void) {
  for (const run of text.matchAll(/\d{4,}/g)) {
    let value = 0
    for (let i = 0; i < run[0].length; i++) {
      value = (value % 1000) * 10 + run[0].charCodeAt(i) - 48
      if (i < 3) continue
      const hash = Math.imul(value, 0x9e3779b1)
      visit(bytes * 8 + (hash >>> 22))
      visit(bytes * 8 + (hash & 1023))
    }
  }
}

function fingerprint(text: string) {
  const bits = Buffer.alloc(/\d{4,}/.test(text) ? bytes + numberBytes : bytes)
  for (let i = 1; i < text.length; i++) {
    for (const bit of positions(text, i)) bits[bit >>> 3] |= 1 << (bit & 7)
  }
  if (bits.length > bytes) numberPositions(text, bit => { bits[bit >>> 3] |= 1 << (bit & 7) })
  return bits
}

export type LibraryScope = { parentID?: string; fileType?: Workbench.LibraryFileType }
type Entry = {
  signature: string
  kind: "page" | "file" | "space" | "folder"
  parentID: string | null
  fileType: Workbench.LibraryFileType | null
  caption: boolean
  body: string
  bits?: Buffer
}

// One bounded hint file for the personal library. It cannot return a result.
// Titles, paths, snippets and original text stay out of the on-disk index.
export class LibraryIndex {
  private entries = new Map<string, Entry>()
  private dirty = false

  constructor(private root: string, source?: string) {
    if (!source) return
    const split = source.indexOf("\n")
    const body = source.slice(split + 1)
    if (split < 0 || source.slice(0, split) !== this.checksum(body)) return
    const decoded = decode(body)
    if (decoded._tag === "None" || decoded.value.length > limit) return
    for (const [id, signature, kind, parentID, fileType, caption, target, value] of decoded.value) {
      const bits = value ? Buffer.from(value, "base64") : undefined
      if (!bits || bits.length === bytes || bits.length === bytes + numberBytes)
        this.entries.set(id, { signature, kind, parentID, fileType, caption, body: target, bits })
    }
  }

  private checksum(body: string) {
    // Older hints predate both script folding and contiguous numeric windows.
    return ["body4", Bun.hash(this.root), process.versions.unicode, Bun.hash(body)].join("-")
  }

  prune(files: string[]) {
    const present = new Set(files)
    for (const id of this.entries.keys()) {
      if (present.has(id + ".json")) continue
      this.entries.delete(id)
      this.dirty = true
    }
  }

  filter(query: string, kind?: Workbench.Kind, scope?: LibraryScope) {
    const term = normalizeSearch(query.trim())
    const probes = Array.from({ length: Math.max(0, term.length - 1) }, (_, i) => positions(term, i + 1)).flat()
    numberPositions(term, bit => probes.push(bit))
    const excludes = (bits: Buffer) => probes.some(bit => bit >= bits.length * 8 || !(bits[bit >>> 3] & (1 << (bit & 7))))
    return {
      term,
      skipItem: (id: string, signature: string, captionsOnly = false) => {
        const item = this.entries.get(id)
        if (!item || item.signature !== signature) return false
        if (kind && kind !== item.kind) return true
        if (scope?.parentID && scope.parentID !== item.parentID) return true
        if (captionsOnly) return !item.caption
        if (scope?.fileType && scope.fileType !== item.fileType)
          return !(term && item.caption && isMediaType(scope.fileType))
        // For an attachment with a separate text body the catalog signature
        // alone is insufficient. Check its actual path and signature below.
        return !item.body && !!item.bits && excludes(item.bits)
      },
      skipBody: (id: string, path: string) => {
        const item = this.entries.get(id)
        if (item?.kind !== "file" || !item.bits || !excludes(item.bits)) return
        const prefix = Bun.hash(path) + "/"
        if (item.body.startsWith(prefix)) return item.body.slice(prefix.length)
      },
      record: (item: Workbench.Item, signature: string) => {
        const previous = this.entries.get(item.id)
        if (previous?.signature === signature || (!previous && this.entries.size >= limit)) return
        const data = item.data
        if (data.kind === "workflow" || data.kind === "experience") return
        const content = data.kind === "page" ? pageBody(data).folded : data.kind === "file" ? normalizeSearch(data.path) : ""
        const bits = data.kind === "file" && hasSearchableBody(data.path)
          ? undefined
          : fingerprint([normalizeSearch(item.title), normalizeSearch(item.description), content].join("\n"))
        this.entries.set(item.id, {
          signature,
          kind: data.kind,
          parentID: item.parentID ?? null,
          fileType: data.kind === "file" ? Workbench.libraryFileType(data.path) : null,
          caption: data.kind === "file" && captionSuffix.test(data.path),
          body: "",
          bits,
        })
        this.dirty = true
      },
      recordBody: (id: string, path: string, signature: string, folded: string) => {
        const item = this.entries.get(id)
        if (item?.kind !== "file" || folded.length > 2 * 1024 * 1024) return
        const body = Bun.hash(path) + "/" + signature
        if (item.body === body) return
        item.body = body
        item.bits = fingerprint(folded)
        this.dirty = true
      },
    }
  }

  snapshot() {
    if (!this.dirty) return
    this.dirty = false
    const body = JSON.stringify(Array.from(this.entries, ([key, item]) => [
      key, item.signature, item.kind, item.parentID, item.fileType, item.caption, item.body, item.bits?.toString("base64") ?? "",
    ]))
    return this.checksum(body) + "\n" + body
  }
}

export type IndexFilter = ReturnType<LibraryIndex["filter"]>
