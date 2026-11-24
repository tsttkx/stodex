import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { setChartData, type SlideChartData } from "@office-kit/pptx"
import { Icon } from "@stodex-ai/ui/icon"
import { useWorkbenchText } from "./copy"
import { WorkbenchSheet } from "./sheet"

export function LibrarySlideChartData(props: {
  chart: SlideChartData
  returnFocus?: HTMLElement
  onClose: () => void
  onSave: () => void
}) {
  const t = useWorkbenchText()
  const spec = props.chart.spec!
  const [state, set] = createStore({
    rows: spec.categories.map((category, index) => ({
      id: index, category, values: spec.series.map((series) => series.values[index]?.toString() ?? ""),
    })),
    next: spec.categories.length,
    error: "",
  })
  const data = createMemo(() => {
    const categories = state.rows.map((row) => row.category)
    const series = spec.series.map((series, index) => ({
      name: series.name, values: state.rows.map((row) => row.values[index].trim() ? Number(row.values[index]) : null),
    }))
    return { categories, series }
  })
  const valid = () => {
    const values = data().series.flatMap((series) => series.values)
    if (!values.length || values.some((value) => value !== null && !Number.isFinite(value))) return false
    if (spec.kind === "pie" || spec.kind === "doughnut") return values.some((value) => (value ?? 0) > 0) && values.every((value) => (value ?? 0) >= 0)
    return true
  }
  return (
    <WorkbenchSheet title={t("librarySlideChartData")} onClose={props.onClose} returnFocus={props.returnFocus}>
      <form class="wb-slide-sheet" onSubmit={(event) => {
        event.preventDefault()
        if (!valid()) return
        try {
          setChartData(props.chart, data())
          props.onSave()
        } catch (error) {
          set("error", error instanceof Error ? error.message : String(error))
        }
      }}>
        <div class="wb-slide-chart-grid">
          <table>
            <thead><tr><th scope="col">{t("librarySlideChartCategory")}</th>
              <For each={spec.series}>{(series) => <th scope="col">{series.name}</th>}</For>
              <th scope="col"><span class="sr-only">{t("librarySlideChartRemoveRow")}</span></th>
            </tr></thead>
            <tbody><For each={state.rows}>{(row, index) =>
              <tr>
                <td><input aria-label={`${t("librarySlideChartCategory")} ${index() + 1}`} value={row.category}
                  onInput={(event) => set("rows", index(), "category", event.currentTarget.value)} /></td>
                <For each={spec.series}>{(series, seriesIndex) =>
                  <td><input type="number" step="any" aria-label={`${series.name} ${index() + 1}`}
                    value={row.values[seriesIndex()]} onInput={(event) => set("rows", index(), "values", seriesIndex(), event.currentTarget.value)} /></td>
                }</For>
                <td><button type="button" class="wb-secondary" aria-label={`${t("librarySlideChartRemoveRow")} ${index() + 1}`}
                  disabled={state.rows.length < 2} onClick={() => set("rows", (rows) => rows.filter((entry) => entry.id !== row.id))}>
                  <Icon name="trash" size="small" />
                </button></td>
              </tr>
            }</For></tbody>
          </table>
        </div>
        <Show when={!valid()}><p role="alert">{t("librarySlideChartInvalid")}</p></Show>
        <Show when={state.error}><p role="alert">{state.error}</p></Show>
        <div class="wb-slide-sheet-actions">
          <button type="button" class="wb-secondary" onClick={() => {
            set("rows", (rows) => [...rows, { id: state.next, category: "", values: spec.series.map(() => "") }])
            set("next", (id) => id + 1)
          }}>{t("librarySlideChartAddRow")}</button>
          <button type="submit" class="wb-primary" disabled={!valid()}>{t("save")}</button>
        </div>
      </form>
    </WorkbenchSheet>
  )
}
