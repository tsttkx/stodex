import type { JSX } from "solid-js"

type Bounds = { left: number; right: number; top: number; bottom: number }

export function libraryFormatPosition(lines: Bounds[], view: Bounds, size: { width: number; height: number }) {
  const gap = 6
  const first = lines.find(line => line.right > line.left && line.right > view.left && line.left < view.right &&
    line.bottom > view.top && line.top < view.bottom)
  if (!first || view.bottom - view.top < size.height + 2 * gap) return
  const middle = (Math.max(view.left, first.left) + Math.min(view.right, first.right)) / 2
  const above = first.top - size.height - gap
  return {
    x: Math.max(view.left + gap, Math.min(middle - size.width / 2, view.right - size.width - gap)),
    y: above >= view.top + gap ? above : Math.min(first.bottom + gap, view.bottom - size.height - gap),
  }
}

export type LibraryInlineMenuPosition = {
  left: number
  inset: number
  above: boolean
  width: number
  maxHeight: number
}

export function libraryInlineMenuPosition(caret: Bounds, page: Bounds, viewport: Bounds, size: { width: number; height: number }, pin = false): LibraryInlineMenuPosition | undefined {
  const gap = 6
  if (!pin && (caret.bottom <= viewport.top || caret.top >= viewport.bottom)) return
  const top = Math.max(viewport.top, Math.min(viewport.bottom, caret.top))
  const bottom = Math.max(viewport.top, Math.min(viewport.bottom, caret.bottom))
  const before = top - viewport.top - gap * 2
  const after = viewport.bottom - bottom - gap * 2
  const above = after < size.height && before > after
  const maxHeight = Math.min(size.height, above ? before : after)
  const leftEdge = Math.max(page.left, viewport.left + gap)
  const rightEdge = Math.min(page.right, viewport.right - gap)
  const width = Math.min(size.width, rightEdge - leftEdge)
  if (maxHeight <= 0 || width <= 0) return
  return {
    above,
    left: Math.max(leftEdge, Math.min(caret.left, rightEdge - width)) - page.left,
    inset: above ? page.bottom - top + gap : bottom - page.top + gap,
    width,
    maxHeight,
  }
}

export function libraryInlineMenuStyle(position: LibraryInlineMenuPosition | undefined): JSX.CSSProperties {
  if (!position) return { visibility: "hidden" }
  return {
    left: `${position.left}px`,
    [position.above ? "bottom" : "top"]: `${position.inset}px`,
    width: `${position.width}px`,
    "max-height": `${position.maxHeight}px`,
  }
}
