// Width-aware truncation/wrapping - needs ink/stringWidth (not leaf-safe).

import { stringWidth } from "@anthropic/ink"
import { getGraphemeSegmenter } from "./intl"

export function truncatePathMiddle(path: string, maxLength: number): string {
  if (stringWidth(path) <= maxLength) return path
  if (maxLength <= 0) return "…"
  if (maxLength < 5) return truncateToWidth(path, maxLength)

  const lastSlash = path.lastIndexOf("/")
  const filename = lastSlash >= 0 ? path.slice(lastSlash) : path
  const directory = lastSlash >= 0 ? path.slice(0, lastSlash) : ""
  const filenameWidth = stringWidth(filename)

  if (filenameWidth >= maxLength - 1) return truncateStartToWidth(path, maxLength)

  const availableForDir = maxLength - 1 - filenameWidth
  if (availableForDir <= 0) return truncateStartToWidth(filename, maxLength)
  return truncateToWidthNoEllipsis(directory, availableForDir) + "…" + filename
}

export function truncateToWidth(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth <= 1) return "…"
  const available = maxWidth - 1
  let width = 0
  let result = ""
  for (const { segment } of getGraphemeSegmenter().segment(text)) {
    const segmentWidth = stringWidth(segment)
    if (width + segmentWidth > available) break
    result += segment
    width += segmentWidth
  }
  return result + "…"
}

export function truncateStartToWidth(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth <= 1) return "…"
  const segments = [...getGraphemeSegmenter().segment(text)]
  let width = 0
  let start = segments.length
  for (let index = segments.length - 1; index >= 0; index--) {
    const segmentWidth = stringWidth(segments[index]!.segment)
    if (width + segmentWidth > maxWidth - 1) break
    width += segmentWidth
    start = index
  }
  return "…" + segments.slice(start).map((item) => item.segment).join("")
}

export function truncateToWidthNoEllipsis(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth <= 0) return ""
  let width = 0
  let result = ""
  for (const { segment } of getGraphemeSegmenter().segment(text)) {
    const segmentWidth = stringWidth(segment)
    if (width + segmentWidth > maxWidth) break
    result += segment
    width += segmentWidth
  }
  return result
}
