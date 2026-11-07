import sliceAnsi from './utils/sliceAnsi.js'
import { stringWidth } from './stringWidth.js'
import type { Styles } from './styles.js'
import { wrapAnsi } from './wrapAnsi.js'
import { getGraphemeSegmenter } from './utils/grapheme.js'

const ELLIPSIS = '…'
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const opening = /^[（［｛〈《「『【〔“‘(\[{]$/u
const closing = /^[）］｝〉》」』】〕”’，。、！？：；％,.!?:;)\]}]$/u

// Chinese prose has legal line breaks inside a space-delimited "word".
// Ink measures and paints the same plain text before reapplying span styles.
function wrapCjkLine(line: string, columns: number, trim: boolean) {
  const text = trim ? line.trim() : line
  if (stringWidth(text) <= columns) return text
  const lines: string[] = []
  let start = 0
  let startCell = 0
  let boundary = 0
  let boundaryCell = 0
  let cell = 0
  let previous = ''
  for (const { segment, index } of getGraphemeSegmenter().segment(text)) {
    if (previous === ' ' || (
      (cjk.test(previous) || cjk.test(segment) || closing.test(previous) || opening.test(segment)) &&
      !opening.test(previous) && !closing.test(segment) && segment !== ' '
    )) {
      boundary = index
      boundaryCell = cell
    }
    const width = stringWidth(segment)
    if (cell + width - startCell > columns && index > start) {
      const end = boundary > start ? boundary : index
      lines.push(text.slice(start, end))
      startCell = end === index ? cell : boundaryCell
      start = end
      // A full-width grapheme can still overflow after moving a long Latin run.
      if (cell + width - startCell > columns && index > start) {
        lines.push(text.slice(start, index))
        start = index
        startCell = cell
      }
    }
    previous = segment
    cell += width
  }
  lines.push(text.slice(start))
  return (trim ? lines.map(row => row.trim()).filter(Boolean) : lines).join('\n')
}

// sliceAnsi may include a boundary-spanning wide char (e.g. CJK at position
// end-1 with width 2 overshoots by 1). Retry with a tighter bound once.
function sliceFit(text: string, start: number, end: number): string {
  const s = sliceAnsi(text, start, end)
  return stringWidth(s) > end - start ? sliceAnsi(text, start, end - 1) : s
}

function truncate(
  text: string,
  columns: number,
  position: 'start' | 'middle' | 'end',
): string {
  if (columns < 1) return ''
  if (columns === 1) return ELLIPSIS

  const length = stringWidth(text)
  if (length <= columns) return text

  if (position === 'start') {
    return ELLIPSIS + sliceFit(text, length - columns + 1, length)
  }
  if (position === 'middle') {
    const half = Math.floor(columns / 2)
    return (
      sliceFit(text, 0, half) +
      ELLIPSIS +
      sliceFit(text, length - (columns - half) + 1, length)
    )
  }
  return sliceFit(text, 0, columns - 1) + ELLIPSIS
}

export default function wrapText(
  text: string,
  maxWidth: number,
  wrapType: Styles['textWrap'],
): string {
  if (wrapType === 'wrap' || wrapType === 'wrap-trim') {
    const options = { trim: wrapType === 'wrap-trim', hard: true }
    if (maxWidth < 1 || !cjk.test(text)) return wrapAnsi(text, maxWidth, options)
    return text.split(/\r?\n/).map(line =>
      // Raw ANSI and tab-bearing callers retain their escape-aware layout.
      cjk.test(line) && !/[\x00-\x1f\x7f-\x9f]/.test(line)
        ? wrapCjkLine(line, maxWidth, options.trim)
        : wrapAnsi(line, maxWidth, options),
    ).join('\n')
  }

  if (wrapType!.startsWith('truncate')) {
    let position: 'end' | 'middle' | 'start' = 'end'

    if (wrapType === 'truncate-middle') {
      position = 'middle'
    }

    if (wrapType === 'truncate-start') {
      position = 'start'
    }

    return truncate(text, maxWidth, position)
  }

  return text
}
