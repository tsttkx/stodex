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
  onEnd?: () => void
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
  const finish = () => {
    flush()
    document.removeEventListener("mouseup", finish)
    props.onEnd?.()
  }
  onCleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    document.removeEventListener("mouseup", finish)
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
      onPointerDown={() => {
        props.onStart?.()
        document.addEventListener("mouseup", finish)
      }}
      onResize={(width) => {
        pending = width
        if (frame === undefined) frame = requestAnimationFrame(flush)
      }}
      onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
        event.preventDefault()
        const delta = (event.key === "ArrowLeft" ? -16 : 16) * (props.edge === "start" ? -1 : 1)
        const width = event.key === "Home" ? props.min : event.key === "End" ? props.max : props.size + delta
        props.onResize(Math.min(props.max, Math.max(props.min, width)))
        props.onEnd?.()
      }}
    />
  )
}
