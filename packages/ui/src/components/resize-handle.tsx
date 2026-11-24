import { onCleanup, splitProps, type JSX } from "solid-js"

export interface ResizeHandleProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, "onResize"> {
  direction: "horizontal" | "vertical"
  edge?: "start" | "end"
  size: number
  min: number
  max: number
  onResize: (size: number) => void
  onResizeStart?: () => void
  onResizeEnd?: (release?: { requested: number; start: number }) => void
  onCollapse?: () => void
  collapseThreshold?: number
}

export function ResizeHandle(props: ResizeHandleProps) {
  const [local, rest] = splitProps(props, [
    "direction",
    "edge",
    "size",
    "min",
    "max",
    "onResize",
    "onResizeStart",
    "onResizeEnd",
    "onCollapse",
    "collapseThreshold",
    "class",
    "classList",
  ])

  let cleanup: (() => void) | undefined
  onCleanup(() => cleanup?.())

  const handlePointerDown: JSX.EventHandler<HTMLDivElement, PointerEvent> = (e) => {
    if (!e.isPrimary || e.button !== 0 || cleanup) return
    e.preventDefault()
    const handle: HTMLDivElement = e.currentTarget
    const pointer = e.pointerId
    handle.setPointerCapture(pointer)
    const edge = local.edge ?? (local.direction === "vertical" ? "start" : "end")
    const start = local.direction === "horizontal" ? e.clientX : e.clientY
    const startSize = local.size
    let current = startSize

    const style = document.body.style
    const previous = ["user-select", "overflow"].map((name) => ({
      name,
      value: style.getPropertyValue(name),
      priority: style.getPropertyPriority(name),
    }))
    style.userSelect = "none"
    style.overflow = "hidden"

    // Chromium can lose captured move/up events when a fast drag crosses an
    // out-of-process iframe. Keep hit testing in this document until release.
    const shield = document.createElement("div")
    shield.dataset.component = "resize-shield"
    shield.setAttribute("aria-hidden", "true")
    Object.assign(shield.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483647",
      cursor: local.direction === "horizontal" ? "col-resize" : "row-resize",
      touchAction: "none",
    })
    document.body.append(shield)

    const resize = (event: PointerEvent) => {
      const pos = local.direction === "horizontal" ? event.clientX : event.clientY
      const next = startSize + (edge === "start" ? start - pos : pos - start)
      if (next === current) return
      current = next
      local.onResize(Math.min(local.max, Math.max(local.min, current)))
    }

    const listeners = new AbortController()
    cleanup = () => {
      listeners.abort()
      shield.remove()
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer)
      previous.forEach((item) => style.setProperty(item.name, item.value, item.priority))
      cleanup = undefined
    }
    const finish = (released = false) => {
      if (!cleanup) return
      cleanup()
      local.onResizeEnd?.(released ? { requested: current, start: startSize } : undefined)
    }
    const options = { signal: listeners.signal, capture: true }
    // The up event can be retargeted to the shield when native capture is
    // interrupted. Finish the gesture anywhere in this window.
    window.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== pointer) return
        if (!(event.buttons & 1)) return finish()
        resize(event)
      },
      options,
    )
    window.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== pointer) return
        resize(event)
        finish(true)
        const threshold = local.collapseThreshold ?? 0
        if (threshold > 0 && current < threshold) local.onCollapse?.()
      },
      options,
    )
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === pointer) finish()
    }
    window.addEventListener("pointercancel", cancel, options)
    handle.addEventListener("lostpointercapture", cancel, options)
    window.addEventListener("blur", () => finish(), options)
    local.onResizeStart?.()
  }

  return (
    <div
      {...rest}
      data-component="resize-handle"
      data-direction={local.direction}
      data-edge={local.edge ?? (local.direction === "vertical" ? "start" : "end")}
      classList={{
        ...local.classList,
        [local.class ?? ""]: !!local.class,
      }}
      onPointerDown={handlePointerDown}
    />
  )
}
