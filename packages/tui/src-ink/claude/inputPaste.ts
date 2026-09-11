import type { PastedText } from "../claude-prompt"

const TRUNCATION_THRESHOLD = 10_000
const PREVIEW_LENGTH = 1_000

export function maybeTruncateMessageForInput(text: string, nextPasteId: number) {
  if (text.length <= TRUNCATION_THRESHOLD) return { truncatedText: text, placeholderContent: "" }
  const startLength = Math.floor(PREVIEW_LENGTH / 2)
  const endLength = Math.floor(PREVIEW_LENGTH / 2)
  const placeholderContent = text.slice(startLength, -endLength)
  const truncatedLines = placeholderContent.length === 0 ? 0 : placeholderContent.split("\n").length
  return {
    truncatedText: `${text.slice(0, startLength)}[...Truncated text #${nextPasteId} +${truncatedLines} lines...]${text.slice(-endLength)}`,
    placeholderContent,
  }
}

export function maybeTruncateInput(input: string, pastedContents: Record<number, PastedText>) {
  const existingIds = Object.keys(pastedContents).map(Number)
  const nextPasteId = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 1
  const result = maybeTruncateMessageForInput(input, nextPasteId)
  if (!result.placeholderContent) return { newInput: input, newPastedContents: pastedContents }
  return {
    newInput: result.truncatedText,
    newPastedContents: {
      ...pastedContents,
      [nextPasteId]: { id: nextPasteId, type: "text" as const, content: result.placeholderContent },
    },
  }
}
