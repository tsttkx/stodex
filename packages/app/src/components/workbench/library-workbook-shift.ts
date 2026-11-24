import { workbookAddress, workbookColumn } from "./library-workbook"

export type SheetShift = { axis: "row" | "col"; at: number; delta: 1 | -1 }

const max = (shift: SheetShift) => shift.axis === "row" ? 1_048_576 : 16_384

function shiftedSpan(start: number, end: number, change: SheetShift) {
  if (start > end) return
  const { at, delta } = change
  if (delta < 0 && start === at && end === at) return
  const first = start + (start > at || (start === at && delta > 0) ? delta : 0)
  const last = end + (end >= at ? delta : 0)
  if (first > max(change) || last > max(change)) throw new Error("The edit would move content beyond the worksheet.")
  return [first, last]
}

const cellPattern = /^(\$?)([a-z]{1,3})(\$?)([1-9]\d*)$/i
function shiftRef(ref: string, change: SheetShift) {
  const [first, last = first] = ref.split(":")
  const parts = [first, last].map((value) => cellPattern.exec(value))
  if (parts[0] && parts[1]) {
    const a = workbookAddress(first.replaceAll("$", "").toUpperCase())
    const b = workbookAddress(last.replaceAll("$", "").toUpperCase())
    if (!a || !b) return ref
    const reversed = a[change.axis] > b[change.axis]
    const span = shiftedSpan(Math.min(a[change.axis], b[change.axis]), Math.max(a[change.axis], b[change.axis]), change)
    if (!span) return ""
    if (reversed) span.reverse()
    const cells = parts.map((part, i) => part![1] + (change.axis === "col" ? workbookColumn(span[i] - 1) : part![2]) +
      part![3] + (change.axis === "row" ? span[i] : part![4]))
    return ref.includes(":") ? cells.join(":") : cells[0]
  }
  if (!ref.includes(":")) return ref
  const col = /^\$?[a-z]{1,3}$/i
  const row = /^\$?[1-9]\d*$/
  if (!(change.axis === "col" ? col : row).test(first) || !(change.axis === "col" ? col : row).test(last)) return ref
  const nums = [first, last].map((value) => change.axis === "col" ?
    workbookAddress(value.replace("$", "").toUpperCase() + "1")?.col : Number(value.replace("$", "")))
  if (!nums[0] || !nums[1]) return ref
  const span = shiftedSpan(Math.min(nums[0], nums[1]), Math.max(nums[0], nums[1]), change)
  if (!span) return ""
  if (nums[0] > nums[1]) span.reverse()
  return [first, last].map((v, i) => (v.startsWith("$") ? "$" : "") + (change.axis === "col" ? workbookColumn(span[i] - 1) : span[i])).join(":")
}

// Consume quoted strings and structured/external references as whole tokens.
const formulaTokens = /"(?:[^"]|"")*"|\[(?:[^[\]]|\[[^\]]*\])*\](?:[\p{L}\d_.]+!\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)?|(?<![\p{L}\p{N}_.!])(?:(('(?:[^']|'')+'|[\p{L}\d_.]+)!)?)(\$?[A-Z]{1,3}\$?[1-9]\d*(?::\$?[A-Z]{1,3}\$?[1-9]\d*)?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d+:\$?\d+)(?![\p{L}\p{N}_.(])/giu

export function shiftWorkbookFormula(formula: string, sheet: string, target: string, change: SheetShift) {
  return formula.replace(formulaTokens, (token, prefix: string | undefined, name: string | undefined, ref: string | undefined) => {
    if (!ref) return token
    const scope = name?.replace(/^'|'$/g, "").replaceAll("''", "'") ?? sheet
    if (scope.toLowerCase() !== target.toLowerCase()) return token
    const moved = shiftRef(ref, change)
    return moved ? (prefix ?? "") + moved : "#REF!"
  })
}

export function shiftWorksheet(doc: Document, name: string, target: string, change: SheetShift) {
  const elements = (tag: string) => Array.from(doc.getElementsByTagNameNS(doc.documentElement.namespaceURI, tag))
  let changed = false
  for (const tag of ["f", "formula", "formula1", "formula2"]) {
    for (const formula of elements(tag)) {
      const initial = formula.textContent ?? ""
      const moved = shiftWorkbookFormula(initial, name, target, change)
      if (moved !== initial) { formula.textContent = moved; changed = true }
    }
  }
  if (name !== target) return changed
  if (change.axis === "row") {
    for (const row of elements("row")) {
      const at = Number(row.getAttribute("r"))
      const span = shiftedSpan(at, at, change)
      if (!span) row.remove()
      else row.setAttribute("r", String(span[0]))
    }
  }
  if (change.axis === "col") {
    for (const col of elements("col")) {
      const span = shiftedSpan(Number(col.getAttribute("min")), Number(col.getAttribute("max")), change)
      if (!span) col.remove()
      else { col.setAttribute("min", String(span[0])); col.setAttribute("max", String(span[1])) }
    }
  }
  for (const cell of elements("c")) {
    const moved = shiftRef(cell.getAttribute("r") ?? "", change)
    if (!moved) cell.remove()
    else cell.setAttribute("r", moved)
  }
  for (const row of elements("row")) row.removeAttribute("spans")
  for (const node of Array.from(doc.querySelectorAll("[ref], [sqref], [activeCell], [topLeftCell]"))) {
    for (const attr of ["ref", "sqref", "activeCell", "topLeftCell"]) {
      const value = node.getAttribute(attr)
      if (!value) continue
      const moved = value.split(/\s+/).map((ref) => shiftRef(ref, change)).filter(Boolean).join(" ")
      if (moved) node.setAttribute(attr, moved)
      else if (attr === "activeCell" || attr === "topLeftCell" || node.localName === "selection") node.setAttribute(attr, "A1")
      else node.remove()
    }
  }
  for (const name of ["mergeCells", "dataValidations", "hyperlinks", "cols"]) {
    for (const collection of elements(name)) {
      if (!collection.children.length) collection.remove()
      else if (collection.hasAttribute("count")) collection.setAttribute("count", String(collection.children.length))
    }
  }
  elements("dimension")[0]?.remove()
  return true
}
