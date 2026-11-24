const svgNamespace = "http://www.w3.org/2000/svg"
const textAttributes = [
  "x", "y", "dx", "dy", "rotate", "transform", "textLength", "lengthAdjust", "text-anchor",
  "font-family", "font-size", "font-style", "font-weight", "letter-spacing", "word-spacing",
  "writing-mode", "text-orientation", "direction", "unicode-bidi", "dominant-baseline", "baseline-shift",
]

type Point = { x: number; y: number }
type Line = { element: SVGTextElement; start: number; offsets: number[] }

export function mountSlideTextLayout(canvas: HTMLElement, svg: string, shape: number, paragraphs: string[]) {
  const original = new DOMParser().parseFromString(svg, "image/svg+xml")
  const source = original.querySelector(`[data-pptx-shape-id="${shape}"]`)
  if (!source) return
  const measurement = document.createElementNS(svgNamespace, "svg")
  const viewBox = original.documentElement.getAttribute("viewBox")
  if (!viewBox) return
  measurement.setAttribute("viewBox", viewBox)
  measurement.setAttribute("aria-hidden", "true")
  measurement.classList.add("wb-slide-text-measurement")
  const offsets: number[] = []
  let cursor = 0
  for (const paragraph of paragraphs) {
    offsets.push(cursor)
    cursor += paragraph.length + 1
  }
  const lines: Line[] = []
  const paragraphCursors = offsets.slice()
  for (const text of source.querySelectorAll("[data-pptx-paragraph] > text:not([aria-hidden=true]):has(tspan)")) {
    const paragraph = Number(text.parentElement?.getAttribute("data-pptx-paragraph"))
    const authored = paragraphs[paragraph]
    if (authored === undefined) continue
    const copy = document.createElementNS(svgNamespace, "text")
    copyText(text, copy)
    const visible = copy.textContent ?? ""
    if (!visible) continue
    const match = authored.indexOf(visible, paragraphCursors[paragraph] - offsets[paragraph])
    if (match < 0) continue
    const start = offsets[paragraph] + match
    paragraphCursors[paragraph] = start + visible.length
    let element: SVGElement = copy
    for (let ancestor = text.parentElement; ancestor && ancestor !== original.documentElement; ancestor = ancestor.parentElement) {
      const transform = ancestor.getAttribute("transform")
      if (!transform) continue
      const group = document.createElementNS(svgNamespace, "g")
      group.setAttribute("transform", transform)
      group.append(element)
      element = group
    }
    measurement.append(element)
    let length = 0
    lines.push({ element: copy, start, offsets: [0, ...Array.from(visible, (character) => length += character.length)] })
  }
  if (!lines.length) return
  canvas.append(measurement)

  const positionAt = (point: Point) => {
    const line = lines.reduce((nearest, entry) =>
      rectangleDistance(entry.element.getBoundingClientRect(), point) <
        rectangleDistance(nearest.element.getBoundingClientRect(), point) ? entry : nearest)
    const matrix = line.element.getScreenCTM()
    if (!matrix) return
    const count = line.element.getNumberOfChars()
    if (!count) return
    const local = new DOMPoint(point.x, point.y).matrixTransform(matrix.inverse())
    let result = line.start
    let nearest = Infinity
    for (let index = 0; index <= count; index++) {
      const caret = linePoint(line.element, count, index)
      const distance = Math.hypot(caret.x - local.x, caret.y - local.y)
      if (distance >= nearest) continue
      nearest = distance
      result = line.start + (count === line.offsets.length - 1 ? line.offsets[index] : index)
    }
    return result
  }

  const guides = (start: number, end: number) => {
    const rect = canvas.getBoundingClientRect()
    if (start === end) {
      const containing = lines.findLast((line) => line.start <= start && line.start + (line.offsets.at(-1) ?? 0) >= start)
      if (!containing) return []
      const range = guide(containing, start, end)
      return range ? [toCanvas(range, rect)] : []
    }
    return lines.flatMap((line) => {
      const last = line.start + (line.offsets.at(-1) ?? 0)
      if (line.start >= end || last <= start) return []
      const range = guide(line, Math.max(line.start, start), Math.min(last, end))
      return range ? [toCanvas(range, rect)] : []
    })
  }

  return { positionAt, guides, dispose: () => measurement.remove() }
}

function copyText(source: Element, target: SVGElement) {
  for (const name of textAttributes) {
    const value = source.getAttribute(name)
    if (value !== null) target.setAttribute(name, value)
  }
  target.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) target.append(node.textContent ?? "")
    if (!(node instanceof Element) || (node.localName !== "tspan" && node.localName !== "a")) continue
    // Hyperlink text keeps its glyph order without copying URLs or other active SVG content.
    const span = document.createElementNS(svgNamespace, "tspan")
    copyText(node, span)
    target.append(span)
  }
}

function rectangleDistance(rect: DOMRect, point: Point) {
  return Math.hypot(
    Math.max(rect.left - point.x, 0, point.x - rect.right),
    Math.max(rect.top - point.y, 0, point.y - rect.bottom),
  )
}

function linePoint(line: SVGTextElement, count: number, index: number) {
  return index === count ? line.getEndPositionOfChar(count - 1) : line.getStartPositionOfChar(index)
}

function guide(line: Line, start: number, end: number) {
  const count = line.element.getNumberOfChars()
  const matrix = line.element.getScreenCTM()
  if (!count || !matrix) return
  const indexOf = (offset: number) => count === line.offsets.length - 1
    ? Math.max(0, line.offsets.findLastIndex((value) => value <= offset - line.start))
    : Math.min(count, Math.max(0, offset - line.start))
  const first = indexOf(start)
  const last = indexOf(end)
  const a = linePoint(line.element, count, first)
  const b = linePoint(line.element, count, last)
  const bounds = line.element.getExtentOfChar(Math.min(first, count - 1))
  const points = start === end
    ? [new DOMPoint(a.x, bounds.y), new DOMPoint(a.x, bounds.y + bounds.height)]
    : [new DOMPoint(a.x, bounds.y), new DOMPoint(b.x, bounds.y),
      new DOMPoint(b.x, bounds.y + bounds.height), new DOMPoint(a.x, bounds.y + bounds.height)]
  return points.map((point) => point.matrixTransform(matrix))
}

function toCanvas(points: Point[], canvas: DOMRect) {
  return points.map(({ x, y }) => `${x - canvas.left},${y - canvas.top}`).join(" ")
}
