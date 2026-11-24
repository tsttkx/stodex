const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

export const workbookNumberFormats = [
  { id: 0, label: "libraryNumberGeneral" }, { id: 1, label: "libraryNumberInteger" },
  { id: 2, label: "libraryNumberDecimal" }, { id: 10, label: "libraryNumberPercent" },
  { id: 4, label: "libraryNumberGrouped" }, { id: 49, label: "libraryNumberText" },
] as const

export type CellFormat = {
  font: string
  size: number
  bold: boolean
  align: string
  fill: string
  fontColor?: string
  border: boolean
  number: number
}

export const defaultCellFormat: CellFormat = { font: "Calibri", size: 11, bold: false, align: "general", fill: "", border: false, number: 0 }
export const initialStyles = '<styleSheet xmlns="' + ns + '"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'

const child = (element: Element | undefined, name: string) => Array.from(element?.children ?? []).find((node) => node.localName === name)

export function readCellFormats(styles?: Document): CellFormat[] {
  if (!styles) return [defaultCellFormat]
  const root = styles.documentElement
  return Array.from(child(root, "cellXfs")?.children ?? [], (xf) => {
    const font = child(root, "fonts")?.children[Number(xf.getAttribute("fontId"))]
    const fill = child(root, "fills")?.children[Number(xf.getAttribute("fillId"))]
    const border = child(root, "borders")?.children[Number(xf.getAttribute("borderId"))]
    const bold = child(font, "b")
    const pattern = child(fill, "patternFill")
    const rgb = child(pattern, "fgColor")?.getAttribute("rgb")
    const ink = child(font, "color")?.getAttribute("rgb")
    return {
      font: child(font, "name")?.getAttribute("val") ?? defaultCellFormat.font,
      size: Number(child(font, "sz")?.getAttribute("val")) || defaultCellFormat.size,
      bold: !!bold && !["0", "false"].includes(bold.getAttribute("val") ?? ""),
      align: child(xf, "alignment")?.getAttribute("horizontal") ?? "general",
      fill: pattern?.getAttribute("patternType") === "solid" && rgb ? "#" + rgb.slice(-6) : "",
      fontColor: ink && /^(?:[\da-f]{2})?[\da-f]{6}$/i.test(ink) ? "#" + ink.slice(-6) : undefined,
      border: ["left", "right", "top", "bottom"].every((side) => !!child(border, side)?.getAttribute("style")),
      number: Number(xf.getAttribute("numFmtId") ?? 0),
    }
  })
}

// Clone the edited style. Other cells can share every record referenced by the XF.
export function writeCellFormat(doc: Document, index: number, patch: Partial<CellFormat>) {
  const root = doc.documentElement
  const group = (name: string) => {
    const result = child(root, name)
    if (!result) throw new Error("Missing workbook style collection: " + name)
    return result
  }
  const intern = (collection: Element, record: Element) => {
    const existing = Array.from(collection.children).findIndex((entry) => entry.isEqualNode(record))
    if (existing >= 0) return existing
    collection.append(record)
    collection.setAttribute("count", String(collection.children.length))
    return collection.children.length - 1
  }
  const xfs = group("cellXfs")
  const original = xfs.children[index] ?? xfs.children[0]
  const xf = original.cloneNode(true) as Element
  const create = (tag: string) => doc.createElementNS(ns, tag)
  if (patch.font !== undefined || patch.size !== undefined || patch.bold !== undefined) {
    const fonts = group("fonts")
    const font = fonts.children[Number(xf.getAttribute("fontId"))].cloneNode(true) as Element
    for (const [key, value] of [["name", patch.font], ["sz", patch.size], ["b", patch.bold]] as const) {
      if (value === undefined) continue
      const entry = child(font, key) ?? create(key)
      entry.setAttribute("val", typeof value === "boolean" ? (value ? "1" : "0") : String(value))
      if (!entry.parentElement) font.append(entry)
      if (key === "name") child(font, "scheme")?.remove()
    }
    xf.setAttribute("fontId", String(intern(fonts, font)))
    xf.setAttribute("applyFont", "1")
  }
  if (patch.fill !== undefined) {
    const fill = create("fill")
    const pattern = create("patternFill")
    pattern.setAttribute("patternType", patch.fill ? "solid" : "none")
    if (patch.fill) {
      const fg = create("fgColor")
      fg.setAttribute("rgb", "FF" + patch.fill.slice(1).toUpperCase())
      pattern.append(fg)
    }
    fill.append(pattern)
    xf.setAttribute("fillId", String(intern(group("fills"), fill)))
    xf.setAttribute("applyFill", "1")
  }
  if (patch.border !== undefined) {
    const borders = group("borders")
    const border = borders.children[Number(xf.getAttribute("borderId"))].cloneNode(true) as Element
    for (const name of ["left", "right", "top", "bottom"]) {
      const side = child(border, name) ?? create(name)
      if (!side.parentElement) border.insertBefore(side, child(border, "diagonal") ?? null)
      if (patch.border) side.setAttribute("style", "thin")
      else { side.removeAttribute("style"); side.replaceChildren() }
    }
    xf.setAttribute("borderId", String(intern(borders, border)))
    xf.setAttribute("applyBorder", "1")
  }
  if (patch.align !== undefined) {
    const align = child(xf, "alignment") ?? create("alignment")
    align.setAttribute("horizontal", patch.align)
    if (!align.parentElement) xf.prepend(align)
    xf.setAttribute("applyAlignment", "1")
  }
  if (patch.number !== undefined) {
    xf.setAttribute("numFmtId", String(patch.number))
    xf.setAttribute("applyNumberFormat", "1")
  }
  return intern(xfs, xf)
}

export function formatWorkbookValue(input: string, format: number, locale: string) {
  if (!input || ![1, 2, 4, 10].includes(format) || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(input)) return input
  const digits = format === 1 ? 0 : 2
  return Number(input).toLocaleString(locale, { style: format === 10 ? "percent" : "decimal",
    useGrouping: format === 4, minimumFractionDigits: digits, maximumFractionDigits: digits })
}
