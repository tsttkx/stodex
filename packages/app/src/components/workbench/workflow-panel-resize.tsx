import { createEffect, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { Persist, persisted } from "@/utils/persist"
import { WebResizeHandle } from "../web-resize-handle"
import "./workflow-panel-resize.css"

export function WorkflowPanelResize() {
  const language = useLanguage()
  const [preference, setPreference, , ready] = persisted(
    Persist.global("workflow-panel-size"), createStore({ width: 420 }),
  )
  const [bounds, setBounds] = createStore({ min: 280, max: 420, width: 420 })
  let marker!: HTMLDivElement
  let editor: HTMLElement | null = null
  let pending: number | undefined
  onMount(() => {
    editor = marker.closest<HTMLElement>(".wb-studio-editor")
    const dock = marker.parentElement
    if (!editor || !dock) return
    const current = editor
    const measure = () => {
      const available = current.clientWidth
      const width = dock.getBoundingClientRect().width
      if (!available || !width) return
      // Matches --wb-workflow-panel-size. The canvas keeps an exposed strip even at maximum width.
      const max = Math.max(1, Math.floor(available - 14 - Math.min(144, available * 0.22)))
      setBounds({ min: Math.min(280, max), max, width: Math.round(width) })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(current)
    observer.observe(dock)
    measure()
    createEffect(() => {
      if (!ready() || current.style.getPropertyValue("--wb-workflow-panel-width")) return
      if (Number.isFinite(preference.width) && preference.width > 0)
        current.style.setProperty("--wb-workflow-panel-width", `${Math.max(280, preference.width)}px`)
    })
    onCleanup(() => observer.disconnect())
  })
  return (
    <div class="wb-panel-resize" ref={marker}>
      <WebResizeHandle
        label={language.locale().startsWith("zh") ? "调整工作流右栏宽度" : "Resize workflow side panel"}
        edge="start" size={bounds.width} min={bounds.min} max={bounds.max}
        onResize={width => {
          pending = Math.max(280, Math.round(width))
          editor?.style.setProperty("--wb-workflow-panel-width", `${pending}px`)
          setBounds("width", Math.min(pending, bounds.max))
        }}
        onEnd={() => {
          if (pending !== undefined) setPreference("width", pending)
          pending = undefined
        }}
      />
    </div>
  )
}
