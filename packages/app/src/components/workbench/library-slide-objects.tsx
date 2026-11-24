import { createEffect, createMemo, For, on, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import {
  emu, getGroupChildren, getShapeBoundsResolved, getShapeFillColorResolved, getShapeId, getShapeKind,
  getShapeName, getShapeRotation, getShapeStrokeColorResolved, getSlideCharts, getSlideShapes, getSlideSize,
  getTableCells, getTableCellSpan, getTableCellText, getTableColumnWidths, getTableRowHeights,
  isChartShape, isShapeHidden, isShapeLocked, isTableShape, setShapeBounds, setShapeFill,
  setShapeStroke, setTableCellText, setTableColumnWidth, setTableRowHeight,
  type PresentationData, type ShapeBounds, type SlideData, type SlideShapeData, type SlideSize, type TableCellData,
} from "@office-kit/pptx"
import { Icon } from "@stodex-ai/ui/icon"
import { useWorkbenchText } from "./copy"
import { LibrarySlideChartData } from "./library-slide-chart-data"
import "./library-slide-objects.css"

type SlideObject = {
  id: number
  shape: SlideShapeData
  bounds: ShapeBounds
  rotation: number
  kind: "text" | "chart" | "table" | "picture" | "shape" | "connector" | "group"
  label: string
}

const editableChartKinds = new Set(["bar", "column", "line", "area", "pie", "doughnut"])

function objectStyle(bounds: ShapeBounds, size: SlideSize, rotation: number): JSX.CSSProperties {
  return {
    left: `${bounds.x * 100 / size.width}%`,
    top: `${bounds.y * 100 / size.height}%`,
    width: `${bounds.w * 100 / size.width}%`,
    height: `${bounds.h * 100 / size.height}%`,
    transform: rotation ? `rotate(${rotation}deg)` : undefined,
  }
}

function scaleTableSizes(sizes: readonly number[], extent: number) {
  const total = sizes.reduce((sum, size) => sum + size, 0)
  if (!total) return sizes.map(() => emu(Math.round(extent / sizes.length)))
  let offset = 0
  return sizes.map((size) => {
    const start = Math.round(offset * extent / total)
    offset += size
    return emu(Math.round(offset * extent / total) - start)
  })
}

function colorValue(value: string | null) {
  return value && /^#?[0-9a-f]{6}$/i.test(value) ? `#${value.replace("#", "")}` : "#18191c"
}

export function LibrarySlideObjects(props: {
  presentation: PresentationData
  slide: SlideData
  version: number
  disabled: boolean
  editing?: number
  textBoxes: ReadonlyMap<number, string>
  onEditText: (id: number, point?: { x: number; y: number }) => void
  onCommitText: () => void
  onDelete: (shape: SlideShapeData) => void
  onChange: () => void
  onError: (message: string) => void
}) {
  const t = useWorkbenchText()
  const size = () => getSlideSize(props.presentation)
  const [state, set] = createStore({
    selected: undefined as number | undefined,
    preview: undefined as ShapeBounds | undefined,
    chartEdit: false,
    cell: undefined as { row: number; column: number; draft: string } | undefined,
  })
  let chartTrigger: HTMLButtonElement | undefined
  let editingCell: TableCellData | undefined
  let drag: {
    object: SlideObject
    id: number
    x: number
    y: number
    scaleX: number
    scaleY: number
    resize: boolean
  } | undefined

  const objects = createMemo(() => {
    props.version
    const shapes = getSlideShapes(props.slide)
    const nested = new Set(shapes.flatMap((shape) => getShapeKind(shape) === "group" ? getGroupChildren(shape).map(getShapeId) : []))
    return new Map(shapes.flatMap((shape): [number, SlideObject][] => {
      const id = getShapeId(shape)
      if (isShapeHidden(shape) || isShapeLocked(shape) || nested.has(id)) return []
      const type = getShapeKind(shape)
      if (type === "graphicFrame" && !isChartShape(shape) && !isTableShape(shape)) return []
      const bounds = getShapeBoundsResolved(props.presentation, shape)
      if (!bounds || (!bounds.w && !bounds.h)) return []
      const name = props.textBoxes.get(id)
      const kind = name ? "text" : isChartShape(shape) ? "chart" : isTableShape(shape) ? "table" : type
      if (kind === "graphicFrame") return []
      return [[id, { id, shape, bounds, kind, rotation: getShapeRotation(shape), label: name || getShapeName(shape) || t("librarySlideObject") }]]
    }))
  })
  const selected = () => state.selected === undefined ? undefined : objects().get(state.selected)
  const chart = createMemo(() => {
    const object = selected()
    if (object?.kind !== "chart") return
    const entry = getSlideCharts(props.slide).find((chart) => getShapeId(chart.shape) === object.id)
    if (entry?.spec && editableChartKinds.has(entry.spec.kind) && entry.spec.categories.length && entry.spec.series.length) return entry
  })
  const table = createMemo(() => {
    const object = selected()
    if (object?.kind !== "table") return
    return {
      rows: getTableRowHeights(object.shape),
      columns: getTableColumnWidths(object.shape),
      cells: new Map(getTableCells(object.shape).flatMap((cells, row) => cells.flatMap((handle, column) => {
        const span = getTableCellSpan(handle)
        if (span.hMerge || span.vMerge) return []
        return [[`${row}:${column}`, {
          handle, row, column,
          style: {
            "grid-row": `${row + 1} / span ${span.rowSpan}`,
            "grid-column": `${column + 1} / span ${span.gridSpan}`,
          },
          label: t("librarySlideCell").replace("{row}", String(row + 1)).replace("{column}", String(column + 1)),
        }] as const]
      }))),
    }
  })
  createEffect(on(() => props.editing, (id) => { if (id !== undefined) set("selected", id) }))
  createEffect(on(objects, (entries) => {
    if (state.selected !== undefined && !entries.has(state.selected)) set("selected", undefined)
  }))

  const change = (write: () => void) => {
    if (props.disabled) return
    try {
      write()
      props.onError("")
      props.onChange()
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error))
    }
  }
  const closeCell = (save: boolean) => {
    const cell = state.cell
    const handle = editingCell
    if (!cell || !handle) return
    editingCell = undefined
    set("cell", undefined)
    if (save && cell.draft !== getTableCellText(handle)) {
      change(() => setTableCellText(handle, cell.draft, { preserveFormatting: true }))
    }
  }
  const select = (id?: number) => {
    if (id === state.selected) return
    closeCell(true)
    props.onCommitText()
    set({ selected: id, preview: undefined, chartEdit: false })
  }
  const boundsChanged = (object: SlideObject, bounds: ShapeBounds) => {
    if (bounds.x === object.bounds.x && bounds.y === object.bounds.y &&
      bounds.w === object.bounds.w && bounds.h === object.bounds.h) return
    change(() => {
      if (object.kind === "table" && (bounds.w !== object.bounds.w || bounds.h !== object.bounds.h)) {
        scaleTableSizes(getTableColumnWidths(object.shape), bounds.w)
          .forEach((width, col) => setTableColumnWidth(object.shape, col, width))
        scaleTableSizes(getTableRowHeights(object.shape), bounds.h)
          .forEach((height, row) => setTableRowHeight(object.shape, row, height))
      }
      setShapeBounds(object.shape, bounds)
    })
  }
  const startDrag = (event: PointerEvent & { currentTarget: Element }, object: SlideObject, resize: boolean) => {
    if (event.button !== 0 || !event.isPrimary || props.disabled || drag) return
    const dimensions = size()
    const rect = event.currentTarget.closest(".wb-slide-canvas")?.getBoundingClientRect()
    if (!dimensions || !rect?.width || !rect.height) return
    select(object.id)
    closeCell(true)
    props.onCommitText()
    drag = {
      object, resize, id: event.pointerId, x: event.clientX, y: event.clientY,
      scaleX: dimensions.width / rect.width, scaleY: dimensions.height / rect.height,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const position = (event: PointerEvent, active: NonNullable<typeof drag>) => {
    const dx = event.clientX - active.x
    const dy = event.clientY - active.y
    if (!state.preview && Math.hypot(dx, dy) < 3) return
    const bounds = active.object.bounds
    const sx = dx * active.scaleX
    const sy = dy * active.scaleY
    if (!active.resize) return { ...bounds, x: emu(Math.round(bounds.x + sx)), y: emu(Math.round(bounds.y + sy)) }
    const angle = active.object.rotation * Math.PI / 180
    const sin = Math.sin(angle)
    const cos = Math.cos(angle)
    const width = Math.max(active.scaleX * 12, bounds.w + sx * cos + sy * sin)
    const height = Math.max(active.scaleY * 12, bounds.h - sx * sin + sy * cos)
    const keepRatio = (event.shiftKey || active.object.kind === "picture") && bounds.w > 0 && bounds.h > 0
    const ratio = Math.abs(width / Math.max(1, bounds.w) - 1) >= Math.abs(height / Math.max(1, bounds.h) - 1)
      ? width / Math.max(1, bounds.w) : height / Math.max(1, bounds.h)
    const scale = Math.max(ratio, active.scaleX * 12 / Math.max(1, bounds.w), active.scaleY * 12 / Math.max(1, bounds.h))
    const w = keepRatio ? bounds.w * scale : width
    const h = keepRatio ? bounds.h * scale : height
    const dw = w - bounds.w
    const dh = h - bounds.h
    return {
      x: emu(Math.round(bounds.x + (dw * cos - dh * sin - dw) / 2)),
      y: emu(Math.round(bounds.y + (dw * sin + dh * cos - dh) / 2)),
      w: emu(Math.round(w)), h: emu(Math.round(h)),
    }
  }
  const endDrag = (event: PointerEvent, cancel = false) => {
    if (drag?.id !== event.pointerId) return
    const active = drag
    drag = undefined
    const next = cancel ? undefined : position(event, active)
    set("preview", undefined)
    if (next) boundsChanged(active.object, next)
  }
  const dragEvents = {
    onPointerMove: (event: PointerEvent) => {
      if (drag?.id === event.pointerId) set("preview", position(event, drag))
    },
    onPointerUp: (event: PointerEvent) => endDrag(event),
    onPointerCancel: (event: PointerEvent) => endDrag(event, true),
    onLostPointerCapture: (event: PointerEvent) => endDrag(event, true),
  }
  const deleteObject = (object: SlideObject) => {
    if (props.disabled) return
    closeCell(true)
    props.onDelete(object.shape)
  }
  const objectKeys = (event: KeyboardEvent) => {
    if (props.disabled || event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (!(event.target instanceof Element) || !event.target.closest(".wb-slide-object-target, .wb-slide-move-handle, .wb-slide-resize-handle")) return
    const object = selected()
    if (!object) return
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault()
      event.stopPropagation()
      deleteObject(object)
      return
    }
    if (event.key === "Escape") {
      select()
      return
    }
    const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (!dx && !dy) return
    event.preventDefault()
    props.onCommitText()
    const step = (event.shiftKey ? 10 : 1) * 9525
    const bounds = object.bounds
    const resize = event.target.classList.contains("wb-slide-resize-handle")
    boundsChanged(object, resize
      ? { ...bounds, w: emu(Math.max(9525, bounds.w + dx * step)), h: emu(Math.max(9525, bounds.h + dy * step)) }
      : { ...bounds, x: emu(bounds.x + dx * step), y: emu(bounds.y + dy * step) })
  }
  return (
    <div class="wb-slide-objects" onKeyDown={objectKeys}
      onPointerDown={(event) => { if (event.target === event.currentTarget && event.button === 0) select() }}>
      <Show when={size()}>{(dimensions) => <>
        <For each={[...objects().keys()]}>{(id) => <Show when={objects().get(id)}>{(object) =>
          <button type="button" class="wb-slide-object-target" style={objectStyle(object().bounds, dimensions(), object().rotation)}
            aria-label={object().label} aria-pressed={state.selected === id} disabled={props.disabled}
            data-slide-object={id} data-slide-object-kind={object().kind}
            onFocus={() => select(id)}
            onClick={(event) => {
              select(id)
              if (object().kind === "text") props.onEditText(id, event.detail ? { x: event.clientX, y: event.clientY } : undefined)
            }}
            onPointerDown={(event) => { if (object().kind !== "text") startDrag(event, object(), false) }} {...dragEvents} />
        }</Show>}</For>
        <Show when={!props.disabled && selected()}>{(object) => {
          const bounds = () => state.preview ?? object().bounds
          return <>
            <div class="wb-slide-object-outline" classList={{ "wb-slide-object-dragging": !!state.preview }}
              style={objectStyle(bounds(), dimensions(), object().rotation)} data-slide-object-selection={object().id}>
              <Show when={object().kind === "text"}>
                <svg class="wb-slide-frame-edge" aria-hidden="true">
                  <rect width="100%" height="100%" fill="none" stroke="transparent" stroke-width="8"
                    onPointerDown={(event) => {
                      if (event.button !== 0 || !event.isPrimary) return
                      event.preventDefault()
                      const target = event.currentTarget.closest(".wb-slide-objects")?.querySelector<HTMLButtonElement>(`[data-slide-object="${object().id}"]`)
                      startDrag(event, object(), false)
                      target?.focus({ preventScroll: true })
                    }} {...dragEvents} />
                </svg>
              </Show>
              <Show when={!state.preview && table()}>{(layout) =>
                <div class="wb-slide-table-hit-area" style={{
                  "grid-template-columns": layout().columns.map((value) => `minmax(0, ${Math.max(1, value)}fr)`).join(" "),
                  "grid-template-rows": layout().rows.map((value) => `minmax(0, ${Math.max(1, value)}fr)`).join(" "),
                }}>
                  <For each={[...layout().cells.keys()]}>{(key) => <Show when={layout().cells.get(key)}>{(cell) =>
                    <Show when={state.cell?.row === cell().row && state.cell?.column === cell().column} fallback={
                      <button type="button" class="wb-slide-cell-target" aria-label={cell().label}
                        style={cell().style} onClick={() => {
                          const { handle, row, column } = cell()
                          editingCell = handle
                          set("cell", { row, column, draft: getTableCellText(handle) })
                        }} />
                    }>
                      <textarea class="wb-slide-cell-editor" aria-label={cell().label} style={cell().style} value={state.cell?.draft ?? ""}
                        ref={(field) => queueMicrotask(() => { if (field.isConnected) field.focus({ preventScroll: true }) })}
                        onInput={(event) => set("cell", "draft", event.currentTarget.value)}
                        onBlur={() => closeCell(true)}
                        onKeyDown={(event) => {
                          if (event.isComposing) return
                          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") closeCell(true)
                          if (event.key === "Enter" && !event.shiftKey || event.key === "Escape") {
                            event.preventDefault()
                            event.stopPropagation()
                            closeCell(event.key === "Enter")
                          }
                        }} />
                    </Show>
                  }</Show>}</For>
                </div>
              }</Show>
              <button type="button" class="wb-slide-move-handle" aria-label={t("librarySlideObjectMove")} title={t("librarySlideObjectMove")}
                onPointerDown={(event) => startDrag(event, object(), false)} {...dragEvents}>⠿</button>
              <button type="button" class="wb-slide-resize-handle" aria-label={t("librarySlideObjectResize")} title={t("librarySlideObjectResize")}
                onPointerDown={(event) => startDrag(event, object(), true)} {...dragEvents} />
            </div>
            <Show when={props.editing === undefined && !state.preview}>
              <div class="wb-inline-tools wb-slide-object-tools" data-slide-format="" role="group" aria-label={t("librarySlideObjectTools")}
                style={{ left: `clamp(4px, ${bounds().x * 100 / dimensions().width}%, calc(100% - 122px))`,
                  top: `max(36px, ${bounds().y * 100 / dimensions().height}%)` }}>
                <Show when={chart()}><button type="button" ref={chartTrigger} onClick={() => set("chartEdit", true)}>
                  {t("librarySlideChartData")}
                </button></Show>
                <Show when={object().kind === "shape" || object().kind === "connector"}>
                  <Show when={object().kind === "shape"}>
                    <input class="wb-slide-color" type="color" aria-label={t("librarySlideShapeFill")} title={t("librarySlideShapeFill")}
                      value={colorValue(getShapeFillColorResolved(props.presentation, object().shape))}
                      onChange={(event) => change(() => setShapeFill(object().shape, `#${event.currentTarget.value.slice(1)}`))} />
                  </Show>
                  <input class="wb-slide-color wb-slide-stroke-color" type="color" aria-label={t("librarySlideShapeStroke")} title={t("librarySlideShapeStroke")}
                    value={colorValue(getShapeStrokeColorResolved(props.presentation, object().shape))}
                    style={{ "--wb-slide-swatch": colorValue(getShapeStrokeColorResolved(props.presentation, object().shape)) }}
                    onChange={(event) => change(() => setShapeStroke(object().shape, { color: `#${event.currentTarget.value.slice(1)}` }))} />
                </Show>
                <button type="button" aria-label={t("librarySlideObjectDelete")} title={t("librarySlideObjectDelete")}
                  onClick={() => deleteObject(object())}><Icon name="trash" size="small" /></button>
              </div>
            </Show>
          </>
        }}</Show>
      </>}</Show>
      <Show when={!props.disabled && state.chartEdit && chart()}>{(entry) =>
        <LibrarySlideChartData chart={entry()} returnFocus={chartTrigger}
          onClose={() => set("chartEdit", false)}
          onSave={() => { set("chartEdit", false); props.onChange() }} />
      }</Show>
    </div>
  )
}
