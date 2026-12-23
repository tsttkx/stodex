import { sify } from "chinese-conv"

// Character-level matching keeps offsets usable in the original transcript.
// Never use the folded text as a file identity or as content to persist.
export function normalizeSearch(text: string) {
  return sify(text.normalize("NFKC").toLowerCase())
}
