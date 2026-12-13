import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Icon } from "@stodex-ai/ui/icon"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useWorkbenchText } from "./copy"
import { WorkbenchIcon } from "./icon"
import LibraryTableMenu, { LibraryTableMenuFooter } from "./library-table-menu"
import { deleteLibraryTableCells, distributeLibraryTableColumns, fitLibraryTableColumn, insertLibraryTableCells, libraryTableShape, moveLibraryTableCells } from "./library-table"

export type LibraryTableMenuKind = "table" | "row" | "column"

export default function LibraryTableControls(props: Omit<Parameters<typeof LibraryTableMenu>[0], "x" | "y" | "open" | "onOpenChange"> & {
  cell?: HTMLTableCellElement
  columns: number[]
  version: number
  open?: LibraryTableMenuKind
  onOpenChange: (kind?: LibraryTableMenuKind) => void
  onMutation: (row: number, column: number) => void
}) {
  const t = useWorkbenchText()
  const [position, setPosition] = createSignal<{ table: DOMRect; cell?: DOMRect; clip: DOMRect }>()
  const [dragCount, setDragCount] = createSignal<{ axis: "row" | "column"; count: number }>()
  createEffect(() => {
    props.version
    const table = props.table
    const cell = props.cell
    const viewport = table.closest(".wb-library-editor")
    if (!viewport) return
    const update = () => setPosition({ table: table.getBoundingClientRect(), cell: cell?.getBoundingClientRect(), clip: viewport.getBoundingClientRect() })
    const observer = new ResizeObserver(update)
    observer.observe(table)
    observer.observe(viewport)
    if (cell) observer.observe(cell)
    window.addEventListener("scroll", update, true)
    window.addEventListener("resize", update)
    update()
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("scroll", update, true)
      window.removeEventListener("resize", update)
    })
  })
  const shape = createMemo(() => {
    props.version
    return libraryTableShape(props.table)
  })
  const cellIndex = (axis: "row" | "column") => {
    props.version
    const cell = props.cell
    if (axis === "column") return cell?.cellIndex ?? 0
    return cell?.parentElement instanceof HTMLTableRowElement ? cell.parentElement.rowIndex : 0
  }
  const length = (axis: "row" | "column") => axis === "row" ? shape().rows : shape().columns
  let changed: "row" | "column" | undefined
  const run = (axis: "row" | "column", action: (index: number) => boolean, destination?: number) => {
    const index = cellIndex(axis)
    const row = axis === "row" ? destination ?? index : cellIndex("row")
    const column = axis === "column" ? destination ?? index : cellIndex("column")
    if (!action(index)) return
    if (props.open === axis) changed = axis
    props.onMutation(row, column)
  }
  const isVisible = (x: number, y: number, clip: DOMRect) => x >= clip.left + 4 && y >= clip.top + 5 && x <= clip.right - 4 && y <= clip.bottom - 5
  const changeOpen = (kind: LibraryTableMenuKind, open: boolean) => {
    if (open || props.open === kind) props.onOpenChange(open ? kind : undefined)
  }

  const axisMenu = (axis: "row" | "column", x: () => number, y: () => number) => {
    const row = axis === "row"
    const index = () => cellIndex(axis)
    let trigger: HTMLButtonElement | undefined
    return <div class="wb-page-table-control" data-table-control={axis} style={{ left: `${x()}px`, top: `${y()}px` }}>
      <MenuV2 modal={false} placement={row ? "left-start" : "bottom-start"} gutter={5} open={props.open === axis}
        onOpenChange={(open) => changeOpen(axis, open)}>
        <MenuV2.Trigger ref={trigger} aria-label={t(row ? "libraryTableRowActions" : "libraryTableColumnActions")} />
        <MenuV2.Portal>
          <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-table-axis-menu"
            onCloseAutoFocus={() => {
              if (changed !== axis) return
              changed = undefined
              const cell = props.cell
              // The dropdown restores its trigger after this callback, even for a moved cell.
              queueMicrotask(() => {
                if (document.activeElement !== trigger || props.open || !cell?.isConnected || cell !== props.cell) return
                cell.closest<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true })
              })
            }}>
            <MenuV2.Item onSelect={() => run(axis, (i) => insertLibraryTableCells(props.table, axis, i), index() + 1)}>
              <Icon name="plus-small" size="small" />{t(row ? "libraryTableRowAbove" : "libraryTableColumnBefore")}
            </MenuV2.Item>
            <MenuV2.Item onSelect={() => run(axis, (i) => insertLibraryTableCells(props.table, axis, i + 1))}>
              <Icon name="plus-small" size="small" />{t(row ? "libraryTableRowBelow" : "libraryTableColumnAfter")}
            </MenuV2.Item>
            <MenuV2.Item disabled={index() === 0}
              onSelect={() => run(axis, (i) => moveLibraryTableCells(props.table, axis, i, i - 1), index() - 1)}>
              <span class="wb-table-direction" data-direction={row ? "up" : "left"} aria-hidden="true"><Icon name="arrow-left" size="small" /></span>
              {t(row ? "libraryTableRowUp" : "libraryTableColumnLeft")}
            </MenuV2.Item>
            <MenuV2.Item disabled={index() >= length(axis) - 1}
              onSelect={() => run(axis, (i) => moveLibraryTableCells(props.table, axis, i, i + 1), index() + 1)}>
              <span class="wb-table-direction" data-direction={row ? "down" : "right"} aria-hidden="true"><Icon name="arrow-right" size="small" /></span>
              {t(row ? "libraryTableRowDown" : "libraryTableColumnRight")}
            </MenuV2.Item>
            <Show when={!row}>
              <MenuV2.Separator />
              <MenuV2.Item onSelect={() => run(axis, (i) => fitLibraryTableColumn(props.table, i))}>
                <InterfaceIcon name="columns-2" size={15} />{t("libraryTableColumnFit")}</MenuV2.Item>
              <MenuV2.Item disabled={props.columns.length < 2}
                onSelect={() => run(axis, () => distributeLibraryTableColumns(props.table, props.columns))}>
                <InterfaceIcon name="columns-3" size={15} />{t("libraryTableColumnDistribute")}</MenuV2.Item>
            </Show>
            <MenuV2.Separator />
            <MenuV2.Item class="wb-table-delete" disabled={length(axis) <= 1}
              onSelect={() => run(axis, (i) => deleteLibraryTableCells(props.table, axis, i), Math.min(index(), length(axis) - 2))}>
              <WorkbenchIcon name="trash" size={15} />{t(row ? "libraryTableRowDelete" : "libraryTableColumnDelete")}
            </MenuV2.Item>
            <LibraryTableMenuFooter updatedAt={props.updatedAt} />
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    </div>
  }

  const appendControl = (axis: "row" | "column", from: () => number, to: () => number, edge: () => number) => {
    const row = axis === "row"
    const center = () => (from() + to()) / 2
    let drag: { pointer: number; start: number; step: number } | undefined
    const coordinate = (event: PointerEvent) => row ? event.clientY : event.clientX
    const countAt = (event: PointerEvent) => drag ? Math.max(1, Math.min(20, 1 + Math.floor((coordinate(event) - drag.start) / drag.step))) : 1
    const append = (count: number) => run(axis, () => insertLibraryTableCells(props.table, axis, length(axis), count))
    return <div class="wb-page-table-control" data-table-control={row ? "add-row" : "add-column"}
      data-drag-count={dragCount()?.axis === axis ? dragCount()?.count : undefined}
      style={{ left: `${row ? center() : edge()}px`, top: `${row ? edge() : center()}px`, [row ? "width" : "height"]: `${to() - from()}px` }}>
      <button type="button" aria-label={t(row ? "libraryTableAddRow" : "libraryTableAddColumn")}
        title={t(row ? "libraryTableDragRow" : "libraryTableDragColumn")}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return
          event.preventDefault()
          const current = position()?.cell
          const size = (row ? current?.height : current?.width) ?? 40
          drag = { pointer: event.pointerId, start: coordinate(event), step: Math.max(24, Math.min(64, size)) }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (drag?.pointer === event.pointerId) setDragCount({ axis, count: countAt(event) })
        }}
        onPointerUp={(event) => {
          if (drag?.pointer !== event.pointerId) return
          const count = countAt(event)
          drag = undefined
          setDragCount(undefined)
          append(count)
        }}
        onLostPointerCapture={() => { drag = undefined; setDragCount(undefined) }}
        onClick={(event) => { if (event.detail === 0) append(1) }} />
    </div>
  }

  return <Show when={position()}>{(bounds) => {
    const table = () => bounds().table
    const cell = () => bounds().cell
    const clip = () => bounds().clip
    const left = () => Math.max(table().left, clip().left)
    const right = () => Math.min(table().right, clip().right)
    const top = () => Math.max(table().top, clip().top)
    const bottom = () => Math.min(table().bottom, clip().bottom)
    const blockX = () => table().left - 28
    const blockY = () => table().top + 13
    return <div class="wb-page-table-ui">
      <Show when={props.open === "table" || isVisible(blockX(), blockY(), clip())}>
        <LibraryTableMenu table={props.table} x={blockX()} y={blockY()} open={props.open === "table"} updatedAt={props.updatedAt}
          onOpenChange={(open) => changeOpen("table", open)} onChange={props.onChange} onSave={props.onSave}
          onInsertBelow={props.onInsertBelow} onDelete={props.onDelete} asMarkdown={props.asMarkdown} />
      </Show>
      <Show when={shape().editable && cell()}>{(active) => (
        <For each={["row", "column"] as const}>{(axis) => {
          const x = () => axis === "row" ? table().left - 1 : active().left + active().width / 2
          const y = () => axis === "row" ? active().top + active().height / 2 : table().top - 1
          return <Show when={props.open === axis || isVisible(x(), y(), clip())}>{axisMenu(axis, x, y)}</Show>
        }}</For>
      )}</Show>
      <Show when={shape().editable && right() > left() && isVisible((left() + right()) / 2, table().bottom + 12, clip())}>
        {appendControl("row", left, right, () => table().bottom + 12)}
      </Show>
      <Show when={shape().editable && bottom() > top() && isVisible(table().right + 12, (top() + bottom()) / 2, clip())}>
        {appendControl("column", top, bottom, () => table().right + 12)}
      </Show>
    </div>
  }}</Show>
}
