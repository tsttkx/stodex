export type PastedTextContent = {
  id: number
  type: "text"
  content: string
}

export function getPastedTextRefNumLines(text: string) {
  return (text.match(/\r\n|\r|\n/g) || []).length
}

export function formatPastedTextRef(id: number, numLines: number) {
  if (numLines === 0) return "[Pasted text #" + id + "]"
  return "[Pasted text #" + id + " +" + numLines + " lines]"
}

export function expandPastedTextRefs(input: string, pastedContents: Record<number, PastedTextContent>) {
  const references = [
    ...input.matchAll(/\[(Pasted text|Image|\.\.\.Truncated text) #(\d+)(?: \+\d+ lines)?(\.)*\]/g),
  ]
    .map((match) => ({
      id: Number.parseInt(match[2] || "0", 10),
      match: match[0],
      index: match.index,
    }))
    .filter((match) => match.id > 0)
  return references.reduceRight((expanded, reference) => {
    const content = pastedContents[reference.id]
    if (!content) return expanded
    return (
      expanded.slice(0, reference.index) +
      content.content +
      expanded.slice(reference.index + reference.match.length)
    )
  }, input)
}
