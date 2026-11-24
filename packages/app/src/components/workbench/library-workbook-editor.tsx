import { createEffect, createMemo, createResource, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { filePreviewBlob } from "../web-file-card"
import { WebLoading } from "../web-loading"
import { libraryAutosave, type LibraryAutosave } from "./library-autosave"
import { useWorkbenchText } from "./copy"
import { LibraryWorkbookToolbar } from "./library-workbook-toolbar"
import { defaultCellFormat, formatWorkbookValue } from "./library-workbook-format"
import { changeLibraryWorkbook, readLibraryWorkbook, updateLibraryWorkbook, workbookAddress, workbookCellEditable, workbookColumn, type LibraryWorkbook } from "./library-workbook"
import "./library-workbook-editor.css"

const rowsPerPage = 32
const columnsPerPage = 12

export default function LibraryWorkbookEditor(props: {
  path: string
  zoom: number
  disabled: boolean
  saveToolbar?: HTMLElement
  preview: () => JSX.Element
  onAutosave?: (handle?: LibraryAutosave) => void
  onDirtyChange?: (dirty: boolean) => void
  onSave: (document: Blob, path: string) => Promise<boolean>
}) {
  const file = useFile()
  const language = useLanguage()
  const t = useWorkbenchText()
  const content = () => file.get(props.path)
  const [workbook] = createResource(() => {
    const data = content()?.content
    return data && { data, path: props.path }
  }, ({ data, path }) => filePreviewBlob(path, data).arrayBuffer().then(readLibraryWorkbook)
    .then((book) => book && { book, path }).catch(() => null))
  const [state, set] = createStore({
    active: undefined as { book: LibraryWorkbook; path: string } | undefined,
    changes: {} as Record<number, Record<string, string | undefined>>,
    sheet: 0, generation: 0, address: "A1", focused: "", savedChanges: "[0,[]]", saving: false, error: "", row: 0, col: 0,
  })
  let editor: HTMLElement | undefined
  const patch = createMemo(() => JSON.stringify([state.generation, Object.entries(state.changes).flatMap(([index, cells]) =>
    Object.entries(cells).flatMap(([ref, value]) => value === undefined ? [] : [[index, ref, value]]))]))
  const dirty = () => patch() !== state.savedChanges
  createEffect(() => props.onDirtyChange?.(dirty()))
  onCleanup(() => props.onDirtyChange?.(false))
  createEffect(on(workbook, (loaded) => {
    if (dirty()) return
    if (loaded?.path === props.path) {
      set({ active: loaded, sheet: Math.min(state.sheet, loaded.book.sheets.length - 1), generation: 0, savedChanges: "[0,[]]" })
      set("changes", reconcile({}))
    }
    if (loaded === null && !workbook.loading) set("active", undefined)
  }))
  const sheet = () => state.active?.book.sheets[state.sheet]
  const conflict = () => dirty() && !state.saving && state.active?.path !== props.path
  const editing = () => !props.disabled && state.active?.path === props.path
  const rows = createMemo(() => Array.from({ length: rowsPerPage }, (_, index) => state.row + index + 1))
  const columns = createMemo(() => Array.from({ length: Math.min(columnsPerPage, 16_384 - state.col) }, (_, index) => workbookColumn(state.col + index)))
  const move = (row: number, col: number) => {
    set({ row: Math.min(1_048_576 - rowsPerPage, Math.max(0, row)), col: Math.min(16_384 - 1, Math.max(0, col)) })
  }
  const formatAt = (ref: string) => state.active?.book.formats[sheet()?.styles[ref] ?? 0] ?? defaultCellFormat
  const change = (command: Parameters<typeof changeLibraryWorkbook>[4]) => {
    if (!state.active || !editing()) return
    try {
      const book = changeLibraryWorkbook(unwrap(state.active.book), unwrap(state.changes), state.sheet, state.address, command)
      set({ active: { book, path: props.path }, changes: {}, generation: state.generation + 1, error: "" })
      set("changes", reconcile({}))
      autosave.schedule()
    } catch (error) {
      set("error", error instanceof Error ? error.message : String(error))
    }
  }
  const autosave = libraryAutosave(dirty, async () => {
    const active = state.active
    if (!active || !editing()) return false
    const snapshot = patch()
    set({ saving: true, error: "" })
    try {
      if (await props.onSave(updateLibraryWorkbook(unwrap(active.book), unwrap(state.changes)), active.path)) {
        set("savedChanges", snapshot)
        return true
      }
      return false
    } catch (error) {
      set("error", error instanceof Error ? error.message : String(error))
      return false
    } finally {
      set("saving", false)
    }
  })
  props.onAutosave?.(autosave)
  onCleanup(() => { autosave.cancel(); props.onAutosave?.(undefined) })
  const save = autosave.flush
  const actions = () => (
    <div class="wb-workbook-save">
      <span role="status">{t(state.saving ? "saving" : dirty() ? "unsaved" : "saved")}</span>
      <button class="wb-secondary" type="button" disabled={!dirty() || !editing()}
        onClick={() => void save()}>{t("save")}</button>
    </div>
  )
  return (
    <Show when={sheet() || (!workbook.loading && (workbook.state !== "unresolved" || content()?.error))} fallback={<WebLoading fill />}>
      <Show when={sheet()} fallback={props.preview()}>
        <section ref={editor} class="wb-workbook-editor" data-component="library-workbook-editor"
          onKeyDown={(event) => {
            if (event.isComposing || event.key.toLowerCase() !== "s" || !(event.ctrlKey || event.metaKey)) return
            event.preventDefault()
            void save()
          }}>
          <Show when={props.saveToolbar} fallback={actions()}>{(mount) => <Portal mount={mount()}>{actions()}</Portal>}</Show>
          <Show when={conflict()}><p class="wb-library-error" role="alert">{t("remoteChange")}</p></Show>
          <Show when={state.error}><p class="wb-library-error" role="alert">{state.error}</p></Show>
          <LibraryWorkbookToolbar address={state.address} format={formatAt(state.address)}
            disabled={!editing() || !workbookCellEditable(sheet()!, state.address)} structureEditable={!!state.active?.book.structureEditable}
            change={(format) => change({ format })} shift={(axis, delta, after) => change({ shift: {
              axis, delta, at: workbookAddress(state.address)![axis] + (after ? 1 : 0),
            } })} />
          <div class="wb-workbook-grid" data-scrollable>
            <table aria-label={sheet()?.name} style={props.zoom ? { zoom: props.zoom } : undefined}>
              <thead><tr><th scope="col" /><For each={columns()}>{(column) => <th scope="col">{column}</th>}</For></tr></thead>
              <tbody><For each={rows()}>{(row) => (
                <tr><th scope="row">{row}</th><For each={columns()}>{(column) => {
                  const ref = `${column}${row}`
                  const original = () => sheet()?.cells[ref] ?? ""
                  const editable = () => !!sheet() && workbookCellEditable(sheet()!, ref)
                  const value = () => state.changes[state.sheet]?.[ref] ?? original()
                  const format = () => formatAt(ref)
                  return <td data-selected={state.address === ref ? "" : undefined} data-filled={format().fill ? "" : undefined} style={{ "--wb-cell-fill": format().fill || undefined,
                    "--wb-cell-ink": format().fontColor || undefined }}>
                    <input style={{ "font-family": format().font, "font-size": format().size + "pt", "font-weight": format().bold ? "bold" : undefined,
                      "text-align": ["left", "center", "right"].includes(format().align) ? format().align as "left" | "center" | "right" : undefined,
                      "box-shadow": format().border ? "inset 0 0 0 1px currentColor" : undefined }}
                    onFocus={() => set({ address: ref, focused: ref })} onBlur={() => set("focused", "")} aria-label={ref} data-address={ref}
                    value={state.focused === ref ? value() : formatWorkbookValue(value(), format().number, language.intl())} maxlength={32767}
                    readOnly={!editing() || !editable()}
                    title={editable() ? undefined : t("libraryWorkbookReadOnly")}
                    onInput={(event) => {
                      const input = event.currentTarget.value
                      const change = input === original() ? undefined : input
                      set("changes", state.sheet, (cells) => ({ ...cells, [ref]: change }))
                      autosave.schedule()
                    }} onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.isComposing) return
                      const address = workbookAddress(ref)!
                      const next = address.row + (event.shiftKey ? -1 : 1)
                      if (next < 1 || next > 1_048_576) return
                      event.preventDefault()
                      if (next <= state.row || next > state.row + rowsPerPage) move(state.row + (event.shiftKey ? -rowsPerPage : rowsPerPage), state.col)
                      queueMicrotask(() => editor?.querySelector<HTMLInputElement>(`[data-address="${column}${next}"]`)?.focus())
                    }} /></td>
                }}</For></tr>
              )}</For></tbody>
            </table>
          </div>
          <footer class="wb-workbook-footer">
            <Show when={(state.active?.book.sheets.length ?? 0) > 1} fallback={<strong>{sheet()?.name}</strong>}>
              <select aria-label={language.t("web.fileCard.worksheet")} value={state.sheet}
                onChange={(event) => set({ sheet: Number(event.currentTarget.value), row: 0, col: 0, address: "A1", focused: "" })}>
                <For each={state.active?.book.sheets}>{(worksheet, index) =>
                  <option value={index()}>{worksheet.name}</option>
                }</For>
              </select>
            </Show>
            <div class="wb-workbook-range">
              <button type="button" aria-label={t("libraryWorkbookEarlierColumns")} disabled={!state.col}
                onClick={() => move(state.row, state.col - columnsPerPage)}>←</button>
              <span>{columns()[0]}–{columns().at(-1)}</span>
              <button type="button" aria-label={t("libraryWorkbookLaterColumns")} disabled={state.col + columnsPerPage >= 16_384}
                onClick={() => move(state.row, state.col + columnsPerPage)}>→</button>
            </div>
            <div class="wb-workbook-range">
              <button type="button" aria-label={t("libraryWorkbookEarlierRows")} disabled={!state.row}
                onClick={() => move(state.row - rowsPerPage, state.col)}>↑</button>
              <span>{rows()[0]}–{rows().at(-1)}</span>
              <button type="button" aria-label={t("libraryWorkbookLaterRows")} disabled={state.row + rowsPerPage >= 1_048_576}
                onClick={() => move(state.row + rowsPerPage, state.col)}>↓</button>
            </div>
          </footer>
        </section>
      </Show>
    </Show>
  )
}
