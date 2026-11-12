import { ResizeHandle } from "@stodex-ai/ui/resize-handle"
import { onCleanup } from "solid-js"

export function WebResizeHandle(props: {
  label: string
  size: number
  min: number
  max: number
  edge?: "start" | "end"
  onResize: (width: number) => void
  onStart?: () => void
  onEnd?: (release?: { requested: number; start: number }) => void
}) {
  let frame: number | undefined
  let pending: number | undefined
  const flush = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    if (pending === undefined) return
    const width = pending
    pending = undefined
    props.onResize(width)
  }
  const finish = (release?: { requested: number; start: number }) => {
    flush()
    props.onEnd?.(release)
  }
  onCleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame)
  })
  return (
    <ResizeHandle
      class="web-column-resize"
      direction="horizontal"
      edge={props.edge}
      role="separator"
      tabIndex={0}
      aria-label={props.label}
      aria-orientation="vertical"
      aria-valuemin={Math.round(props.min)}
      aria-valuemax={Math.round(props.max)}
      aria-valuenow={Math.round(props.size)}
      size={props.size}
      min={props.min}
      max={props.max}
      onResizeStart={props.onStart}
      onResizeEnd={finish}
      onResize={(width) => {
        pending = width
        if (frame === undefined) frame = requestAnimationFrame(flush)
      }}
      onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
        event.preventDefault()
        const delta = (event.key === "ArrowLeft" ? -16 : 16) * (props.edge === "start" ? -1 : 1)
        const start = props.size
        const width = event.key === "Home" ? props.min : event.key === "End" ? props.max : start + delta
        props.onResize(Math.min(props.max, Math.max(props.min, width)))
        props.onEnd?.({ requested: width, start })
      }}
    />
  )
}
