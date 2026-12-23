import { normalizeSearch } from "@stodex-ai/schema/library-search"

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const words = new Intl.Segmenter(undefined, { granularity: "word" })

export function libraryExcerpt(snippet: string, query = "") {
  const text = snippet.trim()
  const term = normalizeSearch(query.trim())
  const offset = term ? normalizeSearch(text).indexOf(term) : -1
  if (offset < 0) return { before: text, hit: "", after: "" }

  // Map normalized offsets back to the original glyphs, including ligatures and composed accents.
  const prefix: string[] = []
  let index = 0
  let end = 0
  for (const { segment, index: start } of graphemes.segment(text)) {
    index += normalizeSearch(segment).length
    if (index <= offset) prefix.push(segment)
    end = start + segment.length
    if (index >= offset + term.length) break
  }
  const before = prefix.join("")
  // Cutting through a number can turn “12 月” into “2 月”. Keep short words whole.
  const start = prefix.length > 16 ? before.length - prefix.slice(-12).join("").length : 0
  const word = start ? words.segment(before).containing(start) : undefined
  const from = word?.isWordLike && word.index < start
    ? (start - word.index <= 4 ? word.index : word.index + word.segment.length)
    : start
  return {
    before: from ? "…" + before.slice(from).trimStart() : before,
    hit: text.slice(before.length, end),
    after: text.slice(end),
  }
}
