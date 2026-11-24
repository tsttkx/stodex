import { initialStyles, readCellFormats, writeCellFormat, type CellFormat } from "./library-workbook-format"
import { shiftWorkbookFormula, shiftWorksheet, type SheetShift } from "./library-workbook-shift"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const relationships = "http://schemas.openxmlformats.org/package/2006/relationships"
const contentTypes = "http://schemas.openxmlformats.org/package/2006/content-types"
const workbookPart = "xl/workbook.xml"
const workbookRelations = "xl/_rels/workbook.xml.rels"
const worksheet = "xl/worksheets/stodex-sheet.xml"
const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml"
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const parts: Record<string, string> = {
  "[Content_Types].xml": `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/><Override PartName="/${worksheet}" ContentType="${contentType}.worksheet+xml"/></Types>`,
  "_rels/.rels": `${xml}<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  "xl/workbook.xml": `${xml}<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets><calcPr fullCalcOnLoad="1"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `${xml}<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/stodex-sheet.xml"/></Relationships>`,
}

export function workbookColumn(index: number): string {
  if (index < 26) return String.fromCharCode(65 + index)
  return workbookColumn(Math.floor(index / 26) - 1) + workbookColumn(index % 26)
}

export function workbookAddress(ref: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref)
  if (!match) return
  const col = [...match[1]].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0)
  const row = Number(match[2])
  if (col > 16_384 || row > 1_048_576) return
  return { col, row }
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const clean = (text: string) => text.toWellFormed().replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")

function sheetXml(cells: Record<string, string | undefined>) {
  const rows = new Map<number, { ref: string; col: number; value: string }[]>()
  for (const [ref, value] of Object.entries(cells)) {
    const address = workbookAddress(ref)
    if (!address || !value) continue
    if (!rows.has(address.row)) rows.set(address.row, [])
    rows.get(address.row)!.push({ ref, col: address.col, value: clean(value) })
  }
  const data = [...rows].sort(([left], [right]) => left - right).map(([row, values]) => {
    const cells = values.sort((left, right) => left.col - right.col).map(({ ref, value }) => {
      if (value.startsWith("=") && value.length > 1) return `<c r="${ref}"><f>${escape(value.slice(1))}</f></c>`
      if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) &&
        value.replace(/[^0-9]/g, "").length <= 15 && Number.isFinite(Number(value))) return `<c r="${ref}"><v>${escape(value)}</v></c>`
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`
    }).join("")
    return `<row r="${row}">${cells}</row>`
  }).join("")
  return `${xml}<worksheet xmlns="${main}"><sheetData>${data}</sheetData></worksheet>`
}

export function writeLibraryWorkbook(cells: Record<string, string | undefined> = {}) {
  const files = Object.fromEntries(Object.entries({ ...parts, [worksheet]: sheetXml(cells) }).map(([name, value]) => [name, strToU8(value)]))
  return workbookBlob(files)
}

type CellAddress = NonNullable<ReturnType<typeof workbookAddress>>
type CellRange = { start: CellAddress; end: CellAddress; keepFirst?: boolean }
type WorkbookSheet = {
  name: string
  part: string
  cells: Record<string, string>
  readOnly: boolean
  styles: Record<string, number>
  locked: Set<string>
  ranges: CellRange[]
}

export type LibraryWorkbook = { files: Record<string, Uint8Array>; sheets: WorkbookSheet[]; formats: CellFormat[]; stylePart?: string; structureEditable: boolean }

const workbookBlob = (files: LibraryWorkbook["files"]) =>
  new Blob([new Uint8Array(zipSync(files))], { type: `${contentType}.sheet` })

function parsePart(files: LibraryWorkbook["files"], name: string) {
  if (!Object.hasOwn(files, name)) throw new Error(`Missing workbook part: ${name}`)
  const doc = new DOMParser().parseFromString(strFromU8(files[name]), "application/xml")
  if (doc.doctype || doc.querySelector("parsererror")) throw new Error(`Invalid workbook part: ${name}`)
  return doc
}

const getRange = (ref: string): CellRange | undefined => {
  const [from, to = from] = ref.split(":")
  const start = workbookAddress(from)
  const end = workbookAddress(to)
  if (start && end) return { start, end }
}
const elements = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS(main, name))

function relationshipPart(rel: Element) {
  const target = rel.getAttribute("Target")
  if (!target || rel.getAttribute("TargetMode") === "External") return
  const uri = new URL(target, "https://workbook.invalid/xl/workbook.xml")
  if (uri.origin === "https://workbook.invalid" && !uri.search && !uri.hash) return decodeURIComponent(uri.pathname.slice(1))
}

function readSheet(sheet: Element, part: string, doc: Document, strings: Element[]): WorkbookSheet {
  const cells: Record<string, string> = {}
  const styles: Record<string, number> = {}
  const locked = new Set<string>()
  const ranges: CellRange[] = elements(doc, "mergeCell").flatMap((cell) => {
    const range = getRange(cell.getAttribute("ref") ?? "")
    return range ? [{ ...range, keepFirst: true }] : []
  })
  for (const cell of elements(elements(doc, "sheetData")[0], "c")) {
    const ref = cell.getAttribute("r") ?? ""
    if (!workbookAddress(ref)) throw new Error("A worksheet cell is missing its address")
    if (cell.hasAttribute("s")) styles[ref] = Number(cell.getAttribute("s"))
    const type = cell.getAttribute("t")
    const formula = elements(cell, "f")[0]
    const value = elements(cell, "v")[0]?.textContent ?? ""
    const string = type === "s" && /^\d+$/.test(value) ? strings[Number(value)] : elements(cell, "is")[0]
    if (type === "s" && !string) throw new Error("A worksheet cell references a missing shared string")
    const richText = string && (elements(string, "r").length || elements(string, "rPh").length)
    if (richText || cell.hasAttribute("cm") || cell.hasAttribute("vm") || (formula && ![null, "normal"].includes(formula.getAttribute("t")))) {
      locked.add(ref)
      const range = formula && getRange(formula.getAttribute("ref") ?? "")
      if (range) ranges.push(range)
    }
    cells[ref] = formula?.textContent ? `=${formula.textContent}`
      : string ? elements(string, "t").filter((element) => element.parentElement?.localName !== "rPh").map((element) => element.textContent).join("")
      : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value
  }
  return {
    name: sheet.getAttribute("name") ?? "",
    part, cells, styles, locked, ranges,
    readOnly: !!elements(doc, "sheetProtection").length || !!elements(doc, "pivotTableParts").length,
  }
}

export function readLibraryWorkbook(buffer: ArrayBuffer): LibraryWorkbook | null {
  // Cap inflated content before allocation. Retain the package parts that are
  // unrelated to the cell edits, including styles, drawings and other sheets.
  let remaining = 96 * 1024 * 1024
  const files = unzipSync(new Uint8Array(buffer), { filter: (entry) => {
    remaining -= entry.originalSize
    if (remaining < 0) throw new Error("The workbook is too large to edit")
    return true
  } })
  return readWorkbookParts(files)
}

function readWorkbookParts(files: LibraryWorkbook["files"]): LibraryWorkbook | null {
  if (Object.keys(files).some((name) => name.toLowerCase().startsWith("_xmlsignatures/"))) return null
  const workbook = parsePart(files, workbookPart)
  if (workbook.documentElement.namespaceURI !== main) return null
  const rels = Array.from(parsePart(files, workbookRelations).getElementsByTagNameNS(relationships, "Relationship"))
  const shared = rels.find((rel) => rel.getAttribute("Type") === `${office}/sharedStrings`)
  const sharedPath = shared && relationshipPart(shared)
  const strings = sharedPath ? elements(parsePart(files, sharedPath), "si") : []
  const sheets = elements(workbook, "sheet").flatMap((sheet) => {
    if (!["visible", null].includes(sheet.getAttribute("state"))) return []
    const rel = rels.find((entry) => entry.getAttribute("Id") === sheet.getAttributeNS(office, "id"))
    if (rel?.getAttribute("Type") !== `${office}/worksheet`) return []
    const part = relationshipPart(rel)
    if (!part) return []
    return [readSheet(sheet, part, parsePart(files, part), strings)]
  })
  const styleRel = rels.find((rel) => rel.getAttribute("Type") === office + "/styles")
  const stylePart = styleRel && relationshipPart(styleRel)
  // These parts carry their own cell anchors or caches. Moving only worksheet cells
  // would detach the imported annotations, drawings, tables, or pivot sources.
  const structureEditable = !Object.keys(files).some((part) => /^xl\/(?:drawings|charts|tables|pivotTables|pivotCache|externalLinks|slicers|threadedComments|comments[^/]*\.xml)/i.test(part))
    && !elements(workbook, "workbookProtection").some((node) => ["1", "true"].includes(node.getAttribute("lockStructure") ?? ""))
  return sheets.length ? { files, sheets, formats: readCellFormats(stylePart ? parsePart(files, stylePart) : undefined), stylePart, structureEditable } : null
}

export function workbookCellEditable(sheet: WorkbookSheet, ref: string) {
  const address = workbookAddress(ref)
  if (!address || sheet.readOnly || sheet.locked.has(ref)) return false
  return !sheet.ranges.some(({ start, end, keepFirst }) => address.row >= start.row && address.row <= end.row &&
    address.col >= start.col && address.col <= end.col && !(keepFirst && address.row === start.row && address.col === start.col))
}

export function updateLibraryWorkbook(workbook: LibraryWorkbook, changes: Record<number, Record<string, string | undefined>>) {
  return workbookBlob(editedWorkbookFiles(workbook, changes))
}

function editedWorkbookFiles(workbook: LibraryWorkbook, changes: Record<number, Record<string, string | undefined>>) {
  const files = { ...workbook.files }
  const serializer = new XMLSerializer()
  const updatePart = (part: string, doc: Document) => { files[part] = strToU8(serializer.serializeToString(doc)) }
  for (const [sheetIndex, values] of Object.entries(changes)) {
    const edits = Object.entries(values).filter(([, value]) => value !== undefined)
    if (!edits.length) continue
    const sheet = workbook.sheets[Number(sheetIndex)]
    if (!sheet) throw new Error("The worksheet is no longer available")
    const doc = parsePart(files, sheet.part)
    const sheetData = elements(doc, "sheetData")[0]
    const rows = new Map(elements(sheetData, "row").map((row) => [Number(row.getAttribute("r")), row]))
    for (const [ref, input] of edits) {
      const address = workbookAddress(ref)
      if (!address || !workbookCellEditable(sheet, ref)) throw new Error(`The cell ${ref} is read-only`)
      const cell = ensureWorkbookCell(doc, sheetData, rows, address, ref)
      const row = cell.parentElement!
      const textOnly = workbook.formats[sheet.styles[ref] ?? 0]?.number === 49
      const boolean = !textOnly && cell.getAttribute("t") === "b" && /^(true|false)$/i.test(input ?? "")
      row.removeAttribute("spans")
      elements(cell, "f").concat(elements(cell, "v"), elements(cell, "is")).forEach((element) => element.remove())
      cell.removeAttribute("t")
      if (boolean) {
        const value = doc.createElementNS(main, "v")
        value.textContent = /^true$/i.test(input!) ? "1" : "0"
        cell.setAttribute("t", "b")
        cell.prepend(value)
      }
      if (input && textOnly) {
        const text = doc.createElementNS(main, "t")
        text.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
        text.textContent = clean(input)
        const inline = doc.createElementNS(main, "is")
        inline.append(text)
        cell.setAttribute("t", "inlineStr")
        cell.prepend(inline)
      }
      if (input && !boolean && !textOnly) {
        const rendered = new DOMParser().parseFromString(sheetXml({ [ref]: input }), "application/xml")
        const source = elements(rendered, "c")[0]
        if (source.hasAttribute("t")) cell.setAttribute("t", source.getAttribute("t")!)
        cell.prepend(...Array.from(source.children).map((element) => doc.importNode(element, true)))
      }
    }
    // The optional dimension cache can become stale when an empty cell is filled.
    elements(doc, "dimension")[0]?.remove()
    updatePart(sheet.part, doc)
  }
  const table = parsePart(files, workbookPart)
  const calc = elements(table, "calcPr")[0] ?? table.createElementNS(main, "calcPr")
  calc.setAttribute("fullCalcOnLoad", "1")
  if (!calc.parentElement) {
    const afterCalc = ["oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr", "smartTagTypes", "webPublishing", "fileRecoveryPr", "webPublishObjects", "extLst"]
    table.documentElement.insertBefore(calc, Array.from(table.documentElement.children)
      .find((child) => child.namespaceURI === main && afterCalc.includes(child.localName)) ?? null)
  }
  updatePart(workbookPart, table)
  const rels = parsePart(files, workbookRelations)
  const chain = Array.from(rels.getElementsByTagNameNS(relationships, "Relationship"))
    .find((rel) => rel.getAttribute("Type") === `${office}/calcChain`)
  const chainPath = chain && relationshipPart(chain)
  if (chain && chainPath) {
    // Excel can rebuild this derived ordering after a formula changes.
    chain.remove()
    delete files[chainPath]
    updatePart(workbookRelations, rels)
    const types = parsePart(files, "[Content_Types].xml")
    Array.from(types.getElementsByTagNameNS(contentTypes, "Override"))
      .find((type) => type.getAttribute("PartName") === `/${chainPath}`)?.remove()
    updatePart("[Content_Types].xml", types)
  }
  return files
}

function ensureWorkbookCell(doc: Document, sheetData: Element, rows: Map<number, Element>, address: CellAddress, ref: string) {
  const row = rows.get(address.row) ?? doc.createElementNS(main, "row")
  if (!row.parentElement) {
    row.setAttribute("r", String(address.row))
    sheetData.insertBefore(row, elements(sheetData, "row").find((next) => Number(next.getAttribute("r")) > address.row) ?? null)
    rows.set(address.row, row)
  }
  const cells = elements(row, "c")
  const cell = cells.find((entry) => entry.getAttribute("r") === ref) ?? doc.createElementNS(main, "c")
  if (!cell.parentElement) {
    cell.setAttribute("r", ref)
    row.insertBefore(cell, cells.find((next) => (workbookAddress(next.getAttribute("r") ?? "")?.col ?? 0) > address.col)
      ?? elements(row, "extLst").find((element) => element.parentElement === row) ?? null)
  }
  return cell
}

export function changeLibraryWorkbook(book: LibraryWorkbook, changes: Parameters<typeof updateLibraryWorkbook>[1],
  sheetIndex: number, ref: string, command: { format: Partial<CellFormat> } | { shift: SheetShift }) {
  const sheet = book.sheets[sheetIndex]
  if (!sheet || !workbookCellEditable(sheet, ref)) throw new Error("The cell is read-only.")
  const files = editedWorkbookFiles(book, changes)
  const save = (part: string, doc: Document) => { files[part] = strToU8(new XMLSerializer().serializeToString(doc)) }
  const rels = parsePart(files, workbookRelations)
  if ("format" in command) {
    const part = book.stylePart ?? "xl/styles.xml"
    const styles = book.stylePart ? parsePart(files, part) : new DOMParser().parseFromString(initialStyles, "application/xml")
    if (!book.stylePart) {
      const relation = rels.createElementNS(relationships, "Relationship")
      relation.setAttribute("Id", "rId" + crypto.randomUUID())
      relation.setAttribute("Type", office + "/styles")
      relation.setAttribute("Target", "/" + part)
      rels.documentElement.append(relation)
      save(workbookRelations, rels)
      const types = parsePart(files, "[Content_Types].xml")
      const override = types.createElementNS(contentTypes, "Override")
      override.setAttribute("PartName", "/" + part)
      override.setAttribute("ContentType", contentType + ".styles+xml")
      types.documentElement.append(override)
      save("[Content_Types].xml", types)
    }
    const doc = parsePart(files, sheet.part)
    const data = elements(doc, "sheetData")[0]
    const rows = new Map(elements(data, "row").map((row) => [Number(row.getAttribute("r")), row]))
    const cell = ensureWorkbookCell(doc, data, rows, workbookAddress(ref)!, ref)
    cell.setAttribute("s", String(writeCellFormat(styles, Number(cell.getAttribute("s")), command.format)))
    save(part, styles)
    save(sheet.part, doc)
  } else {
    if (!book.structureEditable) throw new Error("This workbook contains linked worksheet objects.")
    const doc = parsePart(files, workbookPart)
    const sheets = elements(doc, "sheet")
    for (const entry of sheets) {
      const rel = Array.from(rels.documentElement.children).find((node) => node.getAttribute("Id") === entry.getAttributeNS(office, "id"))
      const part = rel && relationshipPart(rel)
      if (!part || !rel?.getAttribute("Type")?.endsWith("/worksheet")) continue
      const worksheet = parsePart(files, part)
      if (shiftWorksheet(worksheet, entry.getAttribute("name") ?? "", sheet.name, command.shift)) save(part, worksheet)
    }
    for (const entry of elements(doc, "definedName")) {
      const local = entry.hasAttribute("localSheetId") ? sheets[Number(entry.getAttribute("localSheetId"))]?.getAttribute("name") : ""
      entry.textContent = shiftWorkbookFormula(entry.textContent ?? "", local ?? "", sheet.name, command.shift)
    }
    save(workbookPart, doc)
  }
  const updated = readWorkbookParts(files)
  if (!updated) throw new Error("The workbook could not be updated.")
  return updated
}
