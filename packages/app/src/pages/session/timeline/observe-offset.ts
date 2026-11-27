import { observeElementOffset, type VirtualizerOptions } from "@tanstack/solid-virtual"
import { batch } from "solid-js"

type OffsetObserver = VirtualizerOptions<HTMLDivElement, HTMLDivElement>["observeElementOffset"]

export function observeTimelineOffset(
  instance: Parameters<OffsetObserver>[0],
  callback: Parameters<OffsetObserver>[1],
  onScroll?: (element: HTMLDivElement, offset: number) => void,
) {
  const element = instance.scrollElement
  const unsubscribe = observeElementOffset(instance, (offset, scrolling) => {
    // Read the native offset once, before either consumer updates the DOM.
    batch(() => {
      if (scrolling && element) onScroll?.(element, offset)
      callback(offset, scrolling)
    })
  })
  const window = instance.targetWindow
  if (!element || !window?.ResizeObserver) return unsubscribe

  let frame: number | undefined
  const observer = new window.ResizeObserver(() => {
    if (frame !== undefined) return
    frame = window.requestAnimationFrame(() => {
      frame = undefined
      if (!element.isConnected || instance.scrollElement !== element) return
      // A viewport reset can clamp the DOM offset without delivering a scroll
      // event. Reconcile the range after layout without moving the viewport.
      const top = element.scrollTop
      if (Math.abs(top - (instance.scrollOffset ?? 0)) <= 1.5) return
      callback(top, instance.isScrolling)
    })
  })
  observer.observe(element)

  return () => {
    unsubscribe?.()
    observer.disconnect()
    if (frame !== undefined) window.cancelAnimationFrame(frame)
  }
}
