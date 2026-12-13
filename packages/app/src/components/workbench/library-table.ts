const visibility = [
  { value: "off", label: "libraryTableOff" },
  { value: "on", label: "libraryTableOn" },
  { value: "fixed", label: "libraryTableFixed" },
] as const

export const libraryTableSettings = [
  {
    key: "pageTableWidth",
    label: "libraryTableWidth",
    options: [
      { value: "page", label: "libraryTablePageWidth" },
      { value: "content", label: "libraryTableContentWidth" },
    ],
  },
  {
    key: "pageTableColumns",
    label: "libraryTableColumns",
    options: [
      { value: "equal", label: "libraryTableEqual" },
      { value: "auto", label: "libraryTableAuto" },
    ],
  },
  { key: "pageTableRowHeader", label: "libraryTableRowHeader", options: visibility },
  { key: "pageTableColumnHeader", label: "libraryTableColumnHeader", options: visibility },
] as const

type Setting = (typeof libraryTableSettings)[number]
type CellAxis = "row" | "column"
type Width = number | undefined
const minimumColumnWidth = 36
const maximumColumnWidth = 2400
const widthGroup = "colgroup[data-page-table-width-group]"

export function libraryTableOption(table: HTMLTableElement, setting: Setting) {
  const saved = setting.options.find((option) => option.value === table.dataset[setting.key])
  if (saved) return saved
  if (setting.key === "pageTableColumns" && table.dataset.pageTableWidth === "content") return setting.options[1]
  if (setting.key === "pageTableRowHeader") {
    const cells = Array.from(table.rows.item(0)?.cells ?? [])
    return visibility[cells.length && cells.every((cell) => cell.tagName === "TH" && cell.scope !== "row") ? 1 : 0]
  }
  if (setting.key === "pageTableColumnHeader") {
    return visibility[Array.from(table.rows).some((row) => row.cells.item(0)?.scope === "row") ? 1 : 0]
  }
  return setting.options[0]
}

export function setLibraryTableOption(table: HTMLTableElement, setting: Setting, value: string) {
  if (!setting.options.some((option) => option.value === value)) return
  if (setting.key === "pageTableColumns") {
    table.dataset[setting.key] = value
    // A max-content table ignores fixed layout until given a definite width.
    if (value === "equal" && table.dataset.pageTableWidth === "content" && distributeLibraryTableColumns(table)) return
    applyColumnWidths(table, [])
    return
  }
  if (libraryTableOption(table, setting).value === value) return
  if (setting.key !== "pageTableRowHeader" && setting.key !== "pageTableColumnHeader") {
    table.dataset[setting.key] = value
    if (table.dataset.pageTableColumns === "equal" && value === "content" && !table.dataset.pageTableColumnWidths) {
      distributeLibraryTableColumns(table)
    }
    return
  }
  // Read both axes before changing the cells from which older tables infer their headers.
  const rowHeader = (setting.key === "pageTableRowHeader" ? value : libraryTableOption(table, libraryTableSettings[2]).value) !== "off"
  const columnHeader = (setting.key === "pageTableColumnHeader" ? value : libraryTableOption(table, libraryTableSettings[3]).value) !== "off"
  table.dataset[setting.key] = value
  Array.from(table.rows).forEach((row, rowIndex) => {
    Array.from(row.cells).forEach((cell, columnIndex) => {
      if (rowIndex !== 0 && columnIndex !== 0) return
      if (setting.key === "pageTableRowHeader" && rowIndex !== 0) return
      if (setting.key === "pageTableColumnHeader" && columnIndex !== 0) return
      const scope = rowIndex === 0 && rowHeader ? "col" : columnIndex === 0 && columnHeader ? "row" : undefined
      applyCellHeader(cell, scope)
    })
  })
}

export function isLibraryTableMetadata(attribute: string) {
  return attribute.startsWith("data-page-table-")
}

export function libraryTableShape(table: HTMLTableElement) {
  const rows = Array.from(table.rows)
  const columns = rows[0]?.cells.length ?? 0
  // Imported spans and complex row groups keep their original structure.
  const editable = !!rows.length && columns > 0 &&
    table.tBodies.length <= 1 && !table.tFoot && (table.tHead?.children.length ?? 0) <= 1 &&
    !table.querySelector(`table, colgroup:not([data-page-table-width-group]), colgroup[span], col[span]`) &&
    rows.every((row, rowIndex) => row.cells.length === columns &&
      Array.from(row.cells).every((cell, columnIndex) =>
        cell.rowSpan === 1 && cell.colSpan === 1 && (cell.tagName !== "TH" || rowIndex === 0 || columnIndex === 0),
      ),
    )
  return { rows: rows.length, columns, editable }
}

export function insertLibraryTableCells(table: HTMLTableElement, axis: CellAxis, index: number, count = 1) {
  const size = libraryTableShape(table)
  const length = axis === "row" ? size.rows : size.columns
  if (!size.editable || !Number.isInteger(index) || index < 0 || index > length ||
    !Number.isSafeInteger(count) || count < 1 || count > 500) return false
  const headers = tableHeaders(table)
  if (axis === "row") {
    const rows = Array.from(table.rows)
    const inserted = Array.from({ length: count }, () => {
      const row = table.ownerDocument.createElement("tr")
      Array.from({ length: size.columns }, () => insertBlankCell(row, -1))
      return row
    })
    rows.splice(index, 0, ...inserted)
    placeRows(table, rows, headers.row)
  }
  if (axis === "column") {
    const widths = columnWidths(table, size.columns)
    const equal = table.dataset.pageTableColumns === "equal" && widths.every((width) => width === widths[0])
    widths.splice(index, 0, ...Array<Width>(count).fill(equal ? widths[0] : undefined))
    Array.from(table.rows).forEach((row) => {
      Array.from({ length: count }, (_, offset) => insertBlankCell(row, index + offset))
    })
    applyColumnWidths(table, widths)
  }
  applyTableHeaders(table, headers)
  return true
}

export function moveLibraryTableCells(table: HTMLTableElement, axis: CellAxis, from: number, to: number) {
  const size = libraryTableShape(table)
  const length = axis === "row" ? size.rows : size.columns
  if (!size.editable || !validIndex(from, length) || !validIndex(to, length) || from === to) return false
  const headers = tableHeaders(table)
  if (axis === "row") placeRows(table, moved(Array.from(table.rows), from, to), headers.row)
  if (axis === "column") {
    Array.from(table.rows).forEach((row) => row.append(...moved(Array.from(row.cells), from, to)))
    applyColumnWidths(table, moved(columnWidths(table, size.columns), from, to))
  }
  applyTableHeaders(table, headers)
  return true
}

export function deleteLibraryTableCells(table: HTMLTableElement, axis: CellAxis, index: number) {
  const size = libraryTableShape(table)
  const length = axis === "row" ? size.rows : size.columns
  if (!size.editable || length <= 1 || !validIndex(index, length)) return false
  const headers = tableHeaders(table)
  if (axis === "row") {
    const rows = Array.from(table.rows)
    rows.splice(index, 1)[0].remove()
    placeRows(table, rows, headers.row)
  }
  if (axis === "column") {
    const widths = columnWidths(table, size.columns)
    widths.splice(index, 1)
    Array.from(table.rows).forEach((row) => row.cells.item(index)?.remove())
    applyColumnWidths(table, widths)
  }
  applyTableHeaders(table, headers)
  return true
}

export function fitLibraryTableColumn(table: HTMLTableElement, index: number) {
  const size = libraryTableShape(table)
  const win = table.ownerDocument.defaultView
  if (!size.editable || !validIndex(index, size.columns) || !win || !table.isConnected) return false
  const measure = table.ownerDocument.createElement("div")
  // Measure max-content without resizing the open document or moving its selection.
  measure.style.cssText = "position:fixed; inset:0 auto auto -10000px; visibility:hidden; pointer-events:none; width:max-content"
  measure.setAttribute("aria-hidden", "true")
  Array.from(table.rows).forEach((row) => {
    const cell = row.cells[index]
    const item = table.ownerDocument.createElement("div")
    const style = win.getComputedStyle(cell)
    Object.assign(item.style, {
      fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
      fontStyle: style.fontStyle, letterSpacing: style.letterSpacing,
      paddingInline: `${style.paddingInlineStart} ${style.paddingInlineEnd}`,
    })
    item.append(...Array.from(cell.childNodes, (node) => node.cloneNode(true)))
    measure.append(item)
  })
  table.ownerDocument.body.append(measure)
  const width = measure.getBoundingClientRect().width
  measure.remove()
  return setLibraryTableColumnWidth(table, index, width + 2)
}

export function distributeLibraryTableColumns(table: HTMLTableElement, indexes?: number[]) {
  const size = libraryTableShape(table)
  const selected = [...new Set(indexes ?? Array.from({ length: size.columns }, (_, index) => index))]
  if (!size.editable || selected.length < 2 || selected.some((index) => !validIndex(index, size.columns))) return false
  const widths = measuredColumnWidths(table, size.columns)
  const average = selected.reduce((total, column) => total + (widths[column] ?? minimumColumnWidth), 0) /
    selected.length
  selected.forEach((index) => { widths[index] = boundColumnWidth(average) })
  applyColumnWidths(table, widths)
  return true
}

function setLibraryTableColumnWidth(table: HTMLTableElement, index: number, widthPx: number) {
  if (!Number.isFinite(widthPx)) return false
  const widths = measuredColumnWidths(table, table.rows[0].cells.length)
  const width = boundColumnWidth(widthPx)
  if (widths[index] === width) return false
  widths[index] = width
  applyColumnWidths(table, widths)
  return true
}

export function restoreLibraryTableColumnWidths(table: HTMLTableElement) {
  if (!table.hasAttribute("data-page-table-column-widths")) {
    if (table.dataset.pageTableWidth === "content" && table.dataset.pageTableColumns === "equal") {
      distributeLibraryTableColumns(table)
    }
    return
  }
  const size = libraryTableShape(table)
  if (size.editable) applyColumnWidths(table, columnWidths(table, size.columns))
}

function applyCellHeader(cell: HTMLTableCellElement, scope?: "col" | "row") {
  const tag = scope ? "th" : "td"
  if (cell.localName === tag) {
    if (scope) cell.scope = scope
    if (!scope) cell.removeAttribute("scope")
    return
  }
  const replacement = cell.ownerDocument.createElement(tag)
  cell.getAttributeNames().filter((name) => name !== "scope").forEach((name) => {
    replacement.setAttribute(name, cell.getAttribute(name)!)
  })
  replacement.append(...cell.childNodes)
  if (scope) replacement.scope = scope
  cell.replaceWith(replacement)
}

function tableHeaders(table: HTMLTableElement) {
  return {
    row: libraryTableOption(table, libraryTableSettings[2]).value !== "off",
    column: libraryTableOption(table, libraryTableSettings[3]).value !== "off",
  }
}

function applyTableHeaders(table: HTMLTableElement, headers: ReturnType<typeof tableHeaders>) {
  Array.from(table.rows).forEach((row, rowIndex) => {
    Array.from(row.cells).forEach((cell, columnIndex) =>
      applyCellHeader(cell, rowIndex === 0 && headers.row ? "col" : columnIndex === 0 && headers.column ? "row" : undefined),
    )
  })
}

function placeRows(table: HTMLTableElement, rows: HTMLTableRowElement[], header: boolean) {
  const body = table.tBodies[0] ?? table.ownerDocument.createElement("tbody")
  if (!body.parentElement) table.append(body)
  if (header) {
    const head = table.tHead ?? table.ownerDocument.createElement("thead")
    if (!head.parentElement) body.before(head)
    head.append(rows[0])
  }
  body.append(...rows.slice(header ? 1 : 0))
  if (!header) table.tHead?.remove()
}

function insertBlankCell(row: HTMLTableRowElement, index: number) {
  const cell = row.ownerDocument.createElement("td")
  cell.append(row.ownerDocument.createElement("br"))
  row.insertBefore(cell, row.cells.item(index))
}

function validIndex(index: number, length: number) {
  return Number.isInteger(index) && index >= 0 && index < length
}

function moved<T>(items: T[], from: number, to: number) {
  const item = items.splice(from, 1)[0]
  items.splice(to, 0, item)
  return items
}

function boundColumnWidth(width: number) {
  return Math.max(minimumColumnWidth, Math.min(maximumColumnWidth, Math.round(width)))
}

function columnWidths(table: HTMLTableElement, columns: number): Width[] {
  const saved = table.dataset.pageTableColumnWidths?.split(",") ?? []
  return Array.from({ length: columns }, (_, index) => {
    const value = saved[index]
    if (!value || !/^\d{1,4}$/.test(value)) return
    const width = Number(value)
    if (width >= minimumColumnWidth && width <= maximumColumnWidth) return width
  })
}

function measuredColumnWidths(table: HTMLTableElement, columns: number): Width[] {
  const row = table.rows.item(0)
  return columnWidths(table, columns).map((saved, index) => {
    const width = row?.cells.item(index)?.getBoundingClientRect().width
    return width ? boundColumnWidth(width) : saved
  })
}

function applyColumnWidths(table: HTMLTableElement, widths: Width[]) {
  const existing = table.querySelector(`:scope > ${widthGroup}`)
  if (widths.every((width) => width === undefined)) {
    existing?.remove()
    delete table.dataset.pageTableColumnWidths
    table.style.removeProperty("--page-table-measured-width")
    return
  }
  const group = existing ?? table.ownerDocument.createElement("colgroup")
  if (!existing) {
    group.setAttribute("data-page-table-width-group", "")
    const caption = table.caption
    if (caption) caption.after(group)
    if (!caption) table.prepend(group)
  }
  group.replaceChildren(...widths.map((width) => {
    const column = table.ownerDocument.createElement("col")
    if (width !== undefined) column.style.width = `${width}px`
    return column
  }))
  table.dataset.pageTableColumnWidths = widths.join(",")
  if (widths.every((width): width is number => width !== undefined)) {
    table.style.setProperty("--page-table-measured-width", `${widths.reduce((total, width) => total + width, 1)}px`)
    return
  }
  table.style.removeProperty("--page-table-measured-width")
}
