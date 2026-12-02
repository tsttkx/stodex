import { createEffect, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Persist, persisted } from "@/utils/persist"
import { WebResizeHandle } from "../web-resize-handle"
import { useWorkbenchText } from "./copy"

export function LibraryPanelResize(props: { pane: "reference" | "history" }) {
  const t = useWorkbenchText()
  const [preferred, setPreferred, , ready] = persisted(
    Persist.global(`library-${props.pane}-size`), createStore({ width: 0 }),
  )
  const [bounds, setBounds] = createStore({ width: 0, min: 0, max: 0 })
  const property = `--wb-library-${props.pane}-width`
  let marker!: HTMLDivElement
  let workspace: HTMLElement | null = null
  let pending: number | undefined
  onMount(() => {
    workspace = marker.closest<HTMLElement>(".wb-page")
    const pane = marker.parentElement
    if (!workspace || !pane) return
    const measure = () => {
      const style = getComputedStyle(pane)
      const min = Number.parseFloat(style.minWidth)
      const max = Number.parseFloat(style.maxWidth)
      const width = pane.getBoundingClientRect().width
      if (width && Number.isFinite(min) && Number.isFinite(max))
        setBounds({ width, min, max })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(workspace)
    observer.observe(pane)
    const main = workspace.querySelector(":scope > .wb-main")
    if (main) observer.observe(main)
    measure()
    createEffect(() => {
      if (ready() && Number.isFinite(preferred.width) && preferred.width > 0)
        workspace?.style.setProperty(property, `${preferred.width}px`)
    })
    onCleanup(() => observer.disconnect())
  })
  return (
    <div class="wb-library-panel-resize" ref={marker}>
      <WebResizeHandle
        label={t(props.pane === "reference" ? "libraryResizeReference" : "libraryResizeHistory")}
        edge="start" size={bounds.width} min={bounds.min} max={bounds.max}
        onResize={width => {
          pending = Math.round(width)
          workspace?.style.setProperty(property, `${pending}px`)
          setBounds("width", pending)
        }}
        onEnd={() => {
          if (pending !== undefined) setPreferred("width", pending)
          pending = undefined
        }}
      />
    </div>
  )
}
