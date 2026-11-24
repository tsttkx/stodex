import { describe, expect, test } from "bun:test"
import { sanitizeMarkdown } from "@stodex-ai/session-ui/markdown-cache"
import { renderEditableMarkdown } from "@stodex-ai/ui/context/marked"
import {
  deleteLibraryTableCells, distributeLibraryTableColumns, insertLibraryTableCells,
  libraryTableOption, libraryTableSettings, libraryTableShape, moveLibraryTableCells,
  restoreLibraryTableColumnWidths, setLibraryTableOption,
} from "../src/components/workbench/library-table"

function openTable(source: string) {
  const documentPage = document.createElement("div")
  documentPage.innerHTML = sanitizeMarkdown(renderEditableMarkdown(source))
  const table = documentPage.querySelector("table")
  if (!table) throw new Error("Markdown did not produce a table")
  return table
}

const source = [
  "## Notes",
  "",
  "| Record | Result |",
  "| --- | --- |",
  "| **Today** | Done |",
  "| Next | Pending |",
].join("\n")

describe("Page table settings", () => {
  test("turns on column headers, turns off row headers, and preserves the inline content", () => {
    const table = openTable(source)
    expect(libraryTableOption(table, libraryTableSettings[2]).value).toBe("on")
    expect(libraryTableOption(table, libraryTableSettings[3]).value).toBe("off")
    setLibraryTableOption(table, libraryTableSettings[3], "fixed")
    setLibraryTableOption(table, libraryTableSettings[2], "off")
    const reopened = openTable(table.outerHTML)
    expect(libraryTableOption(reopened, libraryTableSettings[2]).value).toBe("off")
    expect(libraryTableOption(reopened, libraryTableSettings[3]).value).toBe("fixed")
    expect(reopened.rows.item(0)?.cells.item(0)?.scope).toBe("row")
    expect(reopened.rows.item(0)?.cells.item(1)?.tagName).toBe("TD")
    expect(reopened.rows.item(1)?.cells.item(0)?.querySelector("strong")?.textContent).toBe("Today")
    setLibraryTableOption(reopened, libraryTableSettings[2], "fixed")
    setLibraryTableOption(reopened, libraryTableSettings[3], "off")
    expect(reopened.rows.item(0)?.cells.item(0)?.scope).toBe("col")
    expect(reopened.rows.item(0)?.cells.item(1)?.scope).toBe("col")
    expect(reopened.rows.item(1)?.cells.item(0)?.tagName).toBe("TD")
  })

  test("reopens sizing, anchors, and plain-text comments through the sanitized Markdown renderer", () => {
    const table = openTable(source)
    setLibraryTableOption(table, libraryTableSettings[0], "content")
    setLibraryTableOption(table, libraryTableSettings[1], "auto")
    setLibraryTableOption(table, libraryTableSettings[0], "invalid")
    table.dataset.pageTableId = "5dfcb36a-ec50-4830-b846-5544acdad50f"
    table.dataset.pageTableComment = 'Review <table> & "notes"'
    const reopened = openTable(`# Saved Page\n\n${table.outerHTML}\n\nNext block`)
    expect(libraryTableOption(reopened, libraryTableSettings[0]).value).toBe("content")
    expect(libraryTableOption(reopened, libraryTableSettings[1]).value).toBe("auto")
    expect(reopened.dataset.pageTableId).toBe(table.dataset.pageTableId)
    expect(reopened.dataset.pageTableComment).toBe(table.dataset.pageTableComment)
    expect(reopened.querySelector("table")).toBeNull()
  })

  test("inserts above and below, moves rows through the header, and keeps cell formatting in place", () => {
    const table = openTable(source)
    setLibraryTableOption(table, libraryTableSettings[3], "fixed")
    expect(insertLibraryTableCells(table, "row", 0)).toBe(true)
    expect(table.tHead?.children.length).toBe(1)
    expect(table.rows[1].cells[0].textContent).toBe("Record")
    expect(table.rows[1].cells[1].tagName).toBe("TD")
    expect(moveLibraryTableCells(table, "row", 2, 0)).toBe(true)
    expect(table.rows[0].cells[0].querySelector("strong")?.textContent).toBe("Today")
    expect(table.rows[0].cells[1].scope).toBe("col")
    expect(insertLibraryTableCells(table, "row", 4, 2)).toBe(true)
    expect(table.rows.length).toBe(6)
    expect(table.rows[5].cells[0].scope).toBe("row")
    expect(deleteLibraryTableCells(table, "row", 1)).toBe(true)
    expect(table.rows[1].cells[0].textContent).toBe("Record")
    expect(table.rows[1].cells[1].textContent).toBe("Result")
  })

  test("keeps widths attached to columns through insertion, movement, deletion, and reopening", () => {
    const table = openTable(source)
    table.dataset.pageTableColumnWidths = "124,64"
    restoreLibraryTableColumnWidths(table)
    expect(insertLibraryTableCells(table, "column", 1, 2)).toBe(true)
    expect(table.rows[0].cells[0].textContent).toBe("Record")
    expect(table.rows[0].cells[3].textContent).toBe("Result")
    expect(moveLibraryTableCells(table, "column", 3, 1)).toBe(true)
    expect(deleteLibraryTableCells(table, "column", 2)).toBe(true)
    expect(table.rows[0].cells[1].textContent).toBe("Result")
    expect(table.dataset.pageTableColumnWidths).toBe("124,64,")
    expect(distributeLibraryTableColumns(table, [0, 1])).toBe(true)
    expect(table.dataset.pageTableColumnWidths).toBe("94,94,")
    const reopened = openTable(table.outerHTML)
    restoreLibraryTableColumnWidths(reopened)
    const widths = [...reopened.querySelectorAll("col")].map((col) => col.style.width)
    expect(widths).toEqual(["94px", "94px", ""])
    expect(libraryTableShape(reopened)).toEqual({ rows: 3, columns: 3, editable: true })
  })

  test("selecting a table-wide sizing mode clears widths even when that mode is already selected", () => {
    const table = openTable(source)
    for (const mode of ["equal", "auto"]) {
      setLibraryTableOption(table, libraryTableSettings[1], mode)
      table.dataset.pageTableColumnWidths = "124,64"
      restoreLibraryTableColumnWidths(table)
      expect(table.querySelectorAll("col")).toHaveLength(2)
      setLibraryTableOption(table, libraryTableSettings[1], mode)
      expect(libraryTableOption(table, libraryTableSettings[1]).value).toBe(mode)
      expect(table.dataset.pageTableColumnWidths).toBeUndefined()
      expect(table.querySelector("colgroup")).toBeNull()
    }
  })

  test("leaves merged cells, malformed widths, and the last row or column safe", () => {
    const merged = openTable("<table><tr><th colspan=2>Joint header</th></tr><tr><td>A</td><td>B</td></tr></table>")
    const input = merged.outerHTML
    expect(libraryTableShape(merged).editable).toBe(false)
    expect(insertLibraryTableCells(merged, "column", 0)).toBe(false)
    expect(moveLibraryTableCells(merged, "row", 1, 0)).toBe(false)
    expect(deleteLibraryTableCells(merged, "row", 0)).toBe(false)
    expect(merged.outerHTML).toBe(input)
    const table = openTable('<table data-page-table-column-widths="calc(9),99"><tr><td>A</td></tr></table>')
    restoreLibraryTableColumnWidths(table)
    expect(table.querySelector("colgroup")).toBeNull()
    expect(table.dataset.pageTableColumnWidths).toBeUndefined()
    expect(deleteLibraryTableCells(table, "row", 0)).toBe(false)
    expect(deleteLibraryTableCells(table, "column", 0)).toBe(false)
  })
})
