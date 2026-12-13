import { createMemo, createResource, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { workbookColumn } from "./workbench/library-workbook"
import readXlsxFile from "read-excel-file/browser"
import { useLanguage } from "@/context/language"
import { WebLoading } from "./web-loading"

const rowsPerPage = 100
const columnsPerPage = 32

export default function WebSpreadsheetPreview(props: { blob: Blob; zoom?: number }) {
  const language = useLanguage()
  const [position, setPosition] = createStore({ sheet: 0, row: 0, column: 0 })
  const [sheets] = createResource(() => props.blob, (blob) => readXlsxFile(blob).catch(() => null))
  const rows = createMemo(() => sheets()?.[position.sheet]?.data ?? [])
  const columns = createMemo(() => rows().reduce((width, row) => Math.max(width, row.length), 0))
  const visibleRows = createMemo(() => rows().slice(position.row, position.row + rowsPerPage))
  const visibleColumns = createMemo(() =>
    Array.from({ length: Math.max(0, Math.min(columnsPerPage, columns() - position.column)) }, (_, index) => position.column + index),
  )
  return (
    <div class="web-data-preview" data-component="web-spreadsheet-preview">
      <Show when={!sheets.loading} fallback={<WebLoading fill />}>
        <Show when={sheets()?.length} fallback={<p role="alert">{language.t("web.fileCard.unavailable")}</p>}>
          <div class="web-data-preview-controls">
            <select aria-label={language.t("web.fileCard.worksheet")} value={position.sheet}
              onChange={(event) => setPosition({ sheet: Number(event.currentTarget.value), row: 0, column: 0 })}>
              <For each={sheets() ?? []}>
                {(sheet, index) => <option value={index()}>{sheet.sheet}</option>}
              </For>
            </select>
            <Show when={rows().length > rowsPerPage}>
              <label>{language.t("web.fileCard.rows")}
                <select value={position.row} onChange={(event) => setPosition("row", Number(event.currentTarget.value))}>
                  <For each={Array.from({ length: Math.ceil(rows().length / rowsPerPage) }, (_, index) => index * rowsPerPage)}>
                    {(row) => <option value={row}>{row + 1}–{Math.min(rows().length, row + rowsPerPage)}</option>}
                  </For>
                </select>
              </label>
            </Show>
            <Show when={columns() > columnsPerPage}>
              <label>{language.t("web.fileCard.columns")}
                <select value={position.column} onChange={(event) => setPosition("column", Number(event.currentTarget.value))}>
                  <For each={Array.from({ length: Math.ceil(columns() / columnsPerPage) }, (_, index) => index * columnsPerPage)}>
                    {(column) => <option value={column}>{column + 1}–{Math.min(columns(), column + columnsPerPage)}</option>}
                  </For>
                </select>
              </label>
            </Show>
          </div>
          <div class="web-data-preview-grid" tabIndex={0} data-scrollable>
            <table style={props.zoom ? { zoom: props.zoom } : undefined}>
              <thead>
                <tr>
                  <th scope="col" />
                  <For each={visibleColumns()}>{(column) => <th scope="col">{workbookColumn(column)}</th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={visibleRows()}>
                  {(row, index) => (
                    <tr>
                      <th scope="row">{position.row + index() + 1}</th>
                      <For each={visibleColumns()}>
                        {(column) => {
                          const cell = row[column]
                          return <td>{cell instanceof Date ? cell.toLocaleString(language.intl()) : String(cell ?? "")}</td>
                        }}
                      </For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </Show>
    </div>
  )
}
