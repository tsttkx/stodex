import { onCleanup } from "solid-js"

export function createDisclosureReveal() {
  let active: AbortController | undefined
  onCleanup(() => active?.abort())

  return (trigger: HTMLElement) => {
    active?.abort()
    // A transcript expands in place. Scrolling to the bottom of a long tool
    // result would take the button the reader just clicked off screen.
    if (trigger.closest('[data-component="session-timeline"]')) return
    const viewport = trigger.closest<HTMLElement>(".scroll-view__viewport, .web-workflow-transcript")
    const id = trigger.getAttribute("aria-controls")
    if (!viewport || !id || trigger.getAttribute("aria-expanded") !== "true") return

    const controller = new AbortController()
    active = controller
    let frame: number | undefined
    controller.signal.addEventListener(
      "abort",
      () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
      },
      { once: true },
    )
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"])
      viewport.addEventListener(event, () => controller.abort(), {
        signal: controller.signal,
        passive: true,
        capture: true,
      })

    frame = requestAnimationFrame(async () => {
      frame = undefined
      const content = document.getElementById(id)
      if (!content || !viewport.contains(content) || controller.signal.aborted) return controller.abort()
      // Resolve the disclosure transition before observing its finite animations.
      content.getBoundingClientRect()
      const animations = [...content.getAnimations(), ...(content.parentElement?.getAnimations() ?? [])].filter(
        (animation) => animation.effect?.getTiming().iterations !== Infinity,
      )
      await Promise.allSettled(animations.map((animation) => animation.finished))
      if (controller.signal.aborted) return

      // The virtualizer publishes the expanded row height through ResizeObserver.
      // Waiting for that measurement gives the viewport enough scroll range.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = undefined
          if (controller.signal.aborted || !content.isConnected || trigger.getAttribute("aria-expanded") !== "true")
            return controller.abort()
          const dock = viewport.matches(".scroll-view__viewport")
            ? viewport.closest('[data-component="session-panel"]')?.querySelector('[data-component="session-prompt-dock"]')
            : undefined
          const moves: { element: HTMLElement; from: number; to: number }[] = []
          let target = content
          for (let parent = content.parentElement; parent; parent = parent.parentElement) {
            const outer = parent === viewport
            const scrollable =
              outer ||
              (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY))
            if (!scrollable) continue
            const bounds = parent.getBoundingClientRect()
            const bottom =
              Math.min(
                bounds.top + parent.clientTop + parent.clientHeight,
                outer ? (dock?.getBoundingClientRect().top ?? Infinity) : Infinity,
              ) - 8
            const distance = target.getBoundingClientRect().bottom - bottom
            const from = parent.scrollTop
            const to = Math.min(parent.scrollHeight - parent.clientHeight, from + Math.max(0, distance))
            if (to - from > 0.5) moves.push({ element: parent, from, to })
            // A nested process list clips the expanded body. Reveal its viewport
            // in the main timeline after revealing the body inside that list.
            target = parent
            if (outer) break
          }
          if (!moves.length) return controller.abort()
          const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 180
          const started = performance.now()
          const scroll = (now: number) => {
            if (controller.signal.aborted) return
            const progress = duration ? Math.min(1, (now - started) / duration) : 1
            const ease = 1 - (1 - progress) ** 3
            moves.forEach(({ element, from, to }) =>
              element.scrollTo({ top: from + (to - from) * ease, behavior: "instant" }),
            )
            if (progress < 1) frame = requestAnimationFrame(scroll)
            else controller.abort()
          }
          frame = requestAnimationFrame(scroll)
        })
      })
    })
  }
}
