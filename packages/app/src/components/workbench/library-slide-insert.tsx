import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { addSlideChart, addSlideLine, addSlideShape, addSlideTable, emu, getSlideShapes,
  type ChartSpec, type SlideData, type SlideSize } from "@office-kit/pptx"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useWorkbenchText } from "./copy"
import { WorkbenchIcon } from "./icon"
import { WorkbenchSheet } from "./sheet"

const charts = [
  ["column", "librarySlideChartColumn", "M3 13h2V8H3zm4 0h2V5H7zm4 0h2V2h-2z"],
  ["bar", "librarySlideChartBar", "M3 3h9v2H3zm0 4h6v2H3zm0 4h3v2H3z"],
  ["line", "librarySlideChartLine", "m2 12 4-4 3 2 5-6"],
  ["area", "librarySlideChartArea", "M2 13V9l4-4 3 3 5-4v9Z"],
  ["pie", "librarySlideChartPie", "M8 2v6h6A6 6 0 0 0 8 2Zm-3 .8A6 6 0 1 0 13.2 11H5Z"],
  ["doughnut", "librarySlideChartDoughnut", "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm0 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z"],
] as const

const shapes = [
  ["rect", "librarySlideShapeRectangle", "M2.5 4h11v8h-11z"],
  ["roundRect", "librarySlideShapeRounded", "M4.5 4h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"],
  ["ellipse", "librarySlideShapeEllipse", "M8 3a5.5 5 0 1 0 0 10 5.5 5 0 0 0 0-10Z"],
  ["triangle", "librarySlideShapeTriangle", "m8 2.5 5.5 10h-11Z"],
  ["diamond", "librarySlideShapeDiamond", "m8 2 6 6-6 6-6-6Z"],
  ["rightArrow", "librarySlideShapeArrow", "M2 6h7V3l5 5-5 5v-3H2Z"],
  ["line", "librarySlideShapeLine", "m3 13 10-10"],
] as const

const maxTableSide = 64

function InsertGlyph(props: { path: string }) {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={props.path} /></svg>
}

export default function LibrarySlideInsert(props: {
  slide?: SlideData | null
  size?: SlideSize | null
  disabled?: boolean
  onBeforeInsert?: () => void
  onInsert: () => void
  onError: (message: string) => void
}) {
  const t = useWorkbenchText()
  const [state, set] = createStore({
    panel: undefined as "table" | typeof charts[number][0] | undefined,
    chartTitle: "", seriesName: "", chartText: "", tableText: "", tableRows: 3, tableColumns: 3, error: "",
  })
  let target: SlideData | undefined
  const blocked = () => !!props.disabled || !props.slide || !props.size
  const activeChart = () => charts.find(([kind]) => kind === state.panel)
  const chartRows = createMemo(() => {
    const lines = state.chartText.split(/\r?\n/).filter((line) => line.trim())
    const rows = lines.map((line) => {
      const separator = line.includes("\t") ? line.indexOf("\t") : line.search(/[,，]/)
      if (separator < 0) return
      const category = line.slice(0, separator).trim()
      const raw = line.slice(separator + 1).trim()
      const number = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw) ? raw.replaceAll(",", "") : raw
      const value = Number(number)
      return category && raw && Number.isFinite(value) ? { category, value } : undefined
    })
    if (!rows.length || rows.some((row) => !row)) return
    const values = rows.map((row) => row!.value)
    if ((state.panel === "pie" || state.panel === "doughnut") && (values.some((value) => value < 0) || !values.some((value) => value > 0))) return
    return { categories: rows.map((row) => row!.category), values }
  })
  const pastedCells = createMemo(() => state.tableText ? state.tableText.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((line) => line.split("\t")) : [])
  const tableOverflow = () => pastedCells().length > state.tableRows || pastedCells().some((row) => row.length > state.tableColumns)
  const open = (panel: NonNullable<typeof state.panel>) => {
    if (blocked() || !props.slide) return
    target = props.slide
    set({ panel, chartTitle: "", seriesName: "", chartText: "", tableText: "", tableRows: 3, tableColumns: 3, error: "" })
  }
  const insert = (write: (slide: SlideData, size: SlideSize) => void, expected?: SlideData) => {
    const slide = props.slide
    const size = props.size
    if (blocked() || !slide || !size || (expected && slide !== expected)) return
    props.onError("")
    set("error", "")
    try {
      props.onBeforeInsert?.()
      write(slide, size)
      props.onInsert()
      set("panel", undefined)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (state.panel) set("error", message)
      if (!state.panel) props.onError(message)
    }
  }
  const addChart = () => {
    const chart = activeChart()
    const rows = chartRows()
    if (!chart || !rows) return
    const kind = chart[0]
    const data = {
      categories: rows.categories,
      series: [{ name: state.seriesName.trim() || t("librarySlideChartDefaultSeries"), values: rows.values }] as const,
      title: state.chartTitle.trim() || undefined,
    }
    const spec: ChartSpec = kind === "pie" ? { ...data, kind } : kind === "doughnut" ? { ...data, kind } : { ...data, kind }
    insert((slide, size) => {
      const shift = (getSlideShapes(slide).length % 4) * 0.02
      addSlideChart(slide, { x: emu(size.width * (0.18 + shift)), y: emu(size.height * (0.17 + shift)),
        w: emu(size.width * 0.64), h: emu(size.height * 0.62), spec, name: t(chart[1]) })
    }, target)
  }
  const addTable = () => {
    const rowCount = state.tableRows
    const columnCount = state.tableColumns
    if (!Number.isInteger(rowCount) || !Number.isInteger(columnCount) || rowCount < 1 || columnCount < 1 ||
      rowCount > maxTableSide || columnCount > maxTableSide || tableOverflow()) return
    const rows = Array.from({ length: rowCount }, (_, row) => Array.from({ length: columnCount }, (_, column) => pastedCells()[row]?.[column] ?? ""))
    insert((slide, size) => {
      const shift = (getSlideShapes(slide).length % 4) * 0.02
      addSlideTable(slide, { x: emu(size.width * (0.16 + shift)), y: emu(size.height * (0.2 + shift)),
        w: emu(size.width * 0.68), h: emu(size.height * Math.min(0.64, 0.11 * rowCount)), rows, name: t("librarySlideTable") })
    }, target)
  }
  const addShape = (shape: typeof shapes[number]) => insert((slide, size) => {
    const shift = (getSlideShapes(slide).length % 5) * 0.025
    const x = emu(size.width * (0.35 + shift))
    const y = emu(size.height * (0.31 + shift))
    const w = emu(Math.min(size.width * 0.24, size.height * 0.36))
    const h = emu(w * (shape[0] === "ellipse" || shape[0] === "diamond" ? 1 : 0.72))
    if (shape[0] === "line") {
      addSlideLine(slide, { from: { x, y: emu(y + h) }, to: { x: emu(x + w), y }, name: t(shape[1]) })
      return
    }
    addSlideShape(slide, { preset: shape[0], name: t(shape[1]), x, y, w, h })
  })

  return <>
    <MenuV2 placement="bottom-start" gutter={5}>
      <MenuV2.Trigger aria-label={t("librarySlideInsertObject")} title={t("librarySlideInsertObject")} disabled={blocked()}>
        <InsertGlyph path="M3 2.5h10v11H3zM8 5v6m-3-3h6" />
      </MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
        <MenuV2.Sub>
          <MenuV2.SubTrigger><InsertGlyph path={charts[0][2]} />{t("librarySlideInsertChart")}</MenuV2.SubTrigger>
          <MenuV2.Portal><MenuV2.SubContent class="web-file-actions-menu wb-library-menu">
            <For each={charts}>{(chart) => <MenuV2.Item onSelect={() => open(chart[0])}>
              <InsertGlyph path={chart[2]} />{t(chart[1])}
            </MenuV2.Item>}</For>
          </MenuV2.SubContent></MenuV2.Portal>
        </MenuV2.Sub>
        <MenuV2.Item onSelect={() => open("table")}><WorkbenchIcon name="sheet" size={16} />{t("librarySlideTable")}</MenuV2.Item>
        <MenuV2.Sub>
          <MenuV2.SubTrigger><InsertGlyph path="M2.5 2.5h7v7h-7zm8.5 3a4 4 0 1 1-5.5 5.5" />{t("librarySlideInsertShape")}</MenuV2.SubTrigger>
          <MenuV2.Portal><MenuV2.SubContent class="web-file-actions-menu wb-library-menu">
            <For each={shapes}>{(shape) => <MenuV2.Item onSelect={() => addShape(shape)}>
              <InsertGlyph path={shape[2]} />{t(shape[1])}
            </MenuV2.Item>}</For>
          </MenuV2.SubContent></MenuV2.Portal>
        </MenuV2.Sub>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
    <Show when={activeChart()}>{(chart) => <WorkbenchSheet title={t(chart()[1])} onClose={() => set("panel", undefined)}>
      <form class="wb-library-form" onSubmit={(event) => { event.preventDefault(); addChart() }}>
        <label>{t("librarySlideChartTitle")}<input maxlength={180} value={state.chartTitle}
          onInput={(event) => set("chartTitle", event.currentTarget.value)} /></label>
        <label>{t("librarySlideChartSeries")}<input maxlength={180} value={state.seriesName} placeholder={t("librarySlideChartDefaultSeries")}
          onInput={(event) => set("seriesName", event.currentTarget.value)} /></label>
        <label>{t("librarySlideChartData")}<textarea rows={5} value={state.chartText} placeholder={t("librarySlideChartHint")}
          onInput={(event) => set("chartText", event.currentTarget.value)} /></label>
        <Show when={state.chartText.trim() && !chartRows()}><p role="alert" class="wb-library-error">{t("librarySlideChartInvalid")}</p></Show>
        <Show when={state.error}><p role="alert" class="wb-library-error">{state.error}</p></Show>
        <button class="wb-primary" type="submit" disabled={blocked() || !chartRows()}>{t("librarySlideInsert")}</button>
      </form>
    </WorkbenchSheet>}</Show>
    <Show when={state.panel === "table"}><WorkbenchSheet title={t("librarySlideInsertTable")} onClose={() => set("panel", undefined)}>
      <form class="wb-library-form" onSubmit={(event) => { event.preventDefault(); addTable() }}>
        <label>{t("librarySlideTableRows")}<input type="number" min={1} max={maxTableSide} required value={state.tableRows}
          onInput={(event) => set("tableRows", event.currentTarget.valueAsNumber)} /></label>
        <label>{t("librarySlideTableColumns")}<input type="number" min={1} max={maxTableSide} required value={state.tableColumns}
          onInput={(event) => set("tableColumns", event.currentTarget.valueAsNumber)} /></label>
        <label>{t("librarySlideTableCells")}<textarea rows={4} value={state.tableText} placeholder={t("librarySlideTableHint")}
          onInput={(event) => set("tableText", event.currentTarget.value)} /></label>
        <Show when={tableOverflow()}><p role="alert" class="wb-library-error">{t("librarySlideTableOverflow")}</p></Show>
        <Show when={state.error}><p role="alert" class="wb-library-error">{state.error}</p></Show>
        <button class="wb-primary" type="submit" disabled={blocked() || tableOverflow()}>{t("librarySlideInsert")}</button>
      </form>
    </WorkbenchSheet></Show>
  </>
}
