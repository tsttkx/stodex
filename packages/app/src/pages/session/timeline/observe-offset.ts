import { observeElementOffset, type VirtualizerOptions } from "@tanstack/solid-virtual"

export const observeTimelineOffset: VirtualizerOptions<HTMLDivElement, HTMLDivElement>["observeElementOffset"] = (
  instance,
  callback,
) => {
  const unsubscribe = observeElementOffset(instance, callback)
  const element = instance.scrollElement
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
      if (Math.abs(element.scrollTop - (instance.scrollOffset ?? 0)) <= 1.5) return
      callback(element.scrollTop, instance.isScrolling)
    })
  })
  observer.observe(element)

  return () => {
    unsubscribe?.()
    observer.disconnect()
    if (frame !== undefined) window.cancelAnimationFrame(frame)
  }
}
