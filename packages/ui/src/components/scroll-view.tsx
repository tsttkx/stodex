import { createEffect, on, onCleanup, onMount, splitProps, type ComponentProps, Show, mergeProps } from "solid-js"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { createStore } from "solid-js/store"
import { useI18n } from "../context/i18n"

export type ScrollViewThumbVisibility = "hover" | "scroll"

export interface ScrollViewProps extends ComponentProps<"div"> {
  viewportRef?: (el: HTMLDivElement) => void
  virtualHeight?: number
  thumbMetrics?: (viewport: HTMLDivElement) => { height: number; scrollRange: number; offset: number } | undefined
  onThumbScroll?: (viewport: HTMLDivElement, delta: number) => void
  onThumbDragChange?: (dragging: boolean) => void
  passiveWheel?: boolean
  orientation?: "vertical" | "horizontal" // currently only vertical is fully implemented for thumb
  thumbVisibility?: ScrollViewThumbVisibility
}

export const scrollKey = (event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (event.shiftKey && event.key !== " ") return

  switch (event.key) {
    case "PageDown":
      return "page-down"
    case "PageUp":
      return "page-up"
    case "Home":
      return "home"
    case "End":
      return "end"
    case "ArrowUp":
      return "up"
    case "ArrowDown":
      return "down"
    case " ":
      return event.shiftKey ? "page-up" : "page-down"
  }
}

export function canScrollKey(element: HTMLElement, key: NonNullable<ReturnType<typeof scrollKey>>) {
  const up = key === "up" || key === "page-up" || key === "home"
  return up ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight
}

export function scrollKeyOwner(
  root: HTMLElement,
  target: EventTarget | null,
  key: NonNullable<ReturnType<typeof scrollKey>>,
) {
  return scrollWheelOwner(root, target, key === "up" || key === "page-up" || key === "home" ? -1 : 1)
}

export function scrollWheelOwner(root: HTMLElement, target: EventTarget | null, delta: number) {
  const element = target instanceof Element ? target : undefined
  let owner = element?.closest<HTMLElement>("[data-scrollable]")
  if (owner && !root.contains(owner)) return owner
  // A code block may sit inside a scrollable process list. At its boundary,
  // keep walking until the region that can actually consume this direction.
  while (owner && owner !== root) {
    if (canScrollKey(owner, delta < 0 ? "up" : "down")) return owner
    const parent = owner.parentElement?.closest<HTMLElement>("[data-scrollable]")
    if (!parent || !root.contains(parent)) return root
    owner = parent
  }
  return root
}

export function isScrollKeyTarget(target: EventTarget | null, key: NonNullable<ReturnType<typeof scrollKey>>) {
  const element = target instanceof HTMLElement ? target : undefined
  if (!element) return true
  if (["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) || element.isContentEditable) return false
  if ((key === "page-up" || key === "page-down") && element.closest('button, a[href], [role="button"]')) return false
  return true
}

export function scrollTopFromThumbPointer(input: {
  pointer: number
  viewportTop: number
  grabOffset: number
  clientHeight: number
  scrollHeight: number
  thumbHeight: number
  previous?: { pointer: number; offset: number }
}) {
  const padding = 8
  const maxThumbTop = input.clientHeight - padding * 2 - input.thumbHeight
  if (maxThumbTop <= 0) return 0
  const position = (pointer: number) => Math.max(0, Math.min(pointer - input.viewportTop - padding - input.grabOffset, maxThumbTop))
  const next = position(input.pointer)
  const range = Math.max(0, input.scrollHeight - input.clientHeight)
  if (!input.previous) return next / maxThumbTop * range
  // History can be inserted or remeasured under a held thumb. Continue from
  // the anchored reading offset, keeping both track ends reachable.
  const last = position(input.previous.pointer)
  const offset = Math.max(0, Math.min(range, input.previous.offset))
  if (next === last) return offset
  if (next < last) return offset * next / last
  return offset + (range - offset) * (next - last) / (maxThumbTop - last)
}

export function ScrollView(props: ScrollViewProps) {
  const i18n = useI18n()
  const merged = mergeProps({ orientation: "vertical", thumbVisibility: "hover" }, props)
  const [local, events, rest] = splitProps(
    merged,
    ["class", "children", "viewportRef", "virtualHeight", "thumbMetrics", "onThumbScroll", "onThumbDragChange", "passiveWheel", "orientation", "thumbVisibility", "style"],
    [
      "onScroll",
      "onWheel",
      "onTouchStart",
      "onTouchMove",
      "onTouchEnd",
      "onTouchCancel",
      "onPointerDown",
      "onClick",
      "onKeyDown",
    ],
  )

  let rootRef!: HTMLDivElement
  let viewportRef!: HTMLDivElement
  let thumbRef!: HTMLDivElement

  const [state, setState] = createStore({
    isHovered: false,
    isDragging: false,
    isScrolling: false,
    thumbHeight: 0,
    thumbTop: 0,
    showThumb: false,
  })
  const isHovered = () => state.isHovered
  const isDragging = () => state.isDragging
  const isScrolling = () => state.isScrolling
  const thumbHeight = () => state.thumbHeight
  const thumbTop = () => state.thumbTop
  const showThumb = () => state.showThumb

  let scrollIdleTimer: ReturnType<typeof setTimeout> | undefined
  let thumbFrame: number | undefined
  let drag: { pointer: number; grabOffset: number; height: number } | undefined

  const markScrolling = () => {
    if (local.thumbVisibility !== "scroll") return
    setState("isScrolling", true)
    if (scrollIdleTimer !== undefined) clearTimeout(scrollIdleTimer)
    scrollIdleTimer = setTimeout(() => setState("isScrolling", false), 800)
  }

  const thumbVisible = () => {
    if (isDragging()) return true
    if (local.thumbVisibility === "scroll") return isScrolling()
    return isHovered()
  }

  onCleanup(() => {
    if (scrollIdleTimer !== undefined) clearTimeout(scrollIdleTimer)
    if (thumbFrame !== undefined) cancelAnimationFrame(thumbFrame)
  })

  const updateThumb = () => {
    if (!viewportRef) return
    // A virtual viewport already knows its range. Reading scrollHeight here
    // would synchronously lay out the history page that was just prepended.
    const metrics = local.thumbMetrics?.(viewportRef)
    const clientHeight = metrics?.height ?? viewportRef.clientHeight
    const maxScrollTop = metrics?.scrollRange ?? viewportRef.scrollHeight - clientHeight

    if (clientHeight <= 16 || maxScrollTop <= 0) {
      if (!drag) setState("showThumb", false)
      return
    }

    const trackPadding = 8
    const trackHeight = clientHeight - trackPadding * 2

    const minThumbHeight = 32
    // Calculate raw thumb height based on ratio
    let height = (clientHeight / (maxScrollTop + clientHeight)) * trackHeight
    height = Math.min(trackHeight, drag?.height ?? Math.max(height, minThumbHeight))

    const maxThumbTop = trackHeight - height

    const top = drag
      ? drag.pointer - viewportRef.getBoundingClientRect().top - trackPadding - drag.grabOffset
      : ((metrics?.offset ?? viewportRef.scrollTop) / maxScrollTop) * maxThumbTop

    // Ensure thumb stays within bounds (shouldn't be necessary due to math above, but good for safety)
    const boundedTop = trackPadding + Math.max(0, Math.min(top, maxThumbTop))

    setState({ showThumb: true, thumbHeight: height, thumbTop: boundedTop })
  }

  onMount(() => {
    const wheel = (event: WheelEvent) => {
      markScrolling()
      const handler = events.onWheel
      const input = event as WheelEvent & { currentTarget: HTMLDivElement; target: Element }
      if (typeof handler === "function") handler(input)
      if (Array.isArray(handler)) handler[0](handler[1], input)
    }
    viewportRef.addEventListener("wheel", wheel, { passive: local.passiveWheel ?? false })
    onCleanup(() => viewportRef.removeEventListener("wheel", wheel))
    if (local.viewportRef) {
      local.viewportRef(viewportRef)
    }

    // Measuring a virtual row can resize its ancestor during observer delivery.
    // Use the published height instead of observing that ancestor a second time.
    createResizeObserver(() => local.virtualHeight === undefined ? [viewportRef, viewportRef.firstElementChild] : [viewportRef], updateThumb)
    createEffect(on(() => local.virtualHeight, updateThumb, { defer: true }))

    updateThumb()
  })

  const onThumbPointerDown = (e: PointerEvent) => {
    if (!e.isPrimary || e.button !== 0 || isDragging()) return
    e.preventDefault()
    e.stopPropagation()
    setState("isDragging", true)
    const grabOffset = e.clientY - thumbRef.getBoundingClientRect().top
    if (local.thumbMetrics?.(viewportRef)) drag = { pointer: e.clientY, grabOffset, height: thumbHeight() }
    local.onThumbDragChange?.(true)

    const thumb = thumbRef
    const pointerId = e.pointerId
    thumb.setPointerCapture(pointerId)

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      const metrics = local.thumbMetrics?.(viewportRef)
      // Several pointer moves can arrive before the next native scroll event.
      const offset = viewportRef.scrollTop
      const top = scrollTopFromThumbPointer({
        pointer: e.clientY,
        viewportTop: viewportRef.getBoundingClientRect().top,
        grabOffset,
        clientHeight: metrics?.height ?? viewportRef.clientHeight,
        scrollHeight: metrics ? metrics.scrollRange + metrics.height : viewportRef.scrollHeight,
        thumbHeight: thumbHeight(),
        previous: drag && { pointer: drag.pointer, offset },
      })
      if (drag) drag.pointer = e.clientY
      if (top !== offset) local.onThumbScroll?.(viewportRef, top - offset)
      viewportRef.scrollTop = top
      if (drag) updateThumb()
    }

    const done = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      thumb.removeEventListener("pointermove", onPointerMove)
      thumb.removeEventListener("pointerup", done)
      thumb.removeEventListener("pointercancel", done)
      thumb.removeEventListener("lostpointercapture", done)
      drag = undefined
      setState("isDragging", false)
      if (thumb.hasPointerCapture(pointerId)) thumb.releasePointerCapture(pointerId)
      local.onThumbDragChange?.(false)
      updateThumb()
    }

    thumb.addEventListener("pointermove", onPointerMove)
    thumb.addEventListener("pointerup", done)
    thumb.addEventListener("pointercancel", done)
    thumb.addEventListener("lostpointercapture", done)
  }

  // Keybinds implementation
  // We ensure the viewport has a tabindex so it can receive focus
  // We can also explicitly catch PageUp/Down if we want smooth scroll or specific behavior,
  // but native usually handles this perfectly. Let's explicitly ensure it behaves well.
  const onKeyDown = (e: KeyboardEvent) => {
    // If user is focused on an input inside the scroll view, don't hijack keys
    if (document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) {
      return
    }
    const next = scrollKey(e)
    if (!next) return
    if (!isScrollKeyTarget(e.target, next)) return
    if (scrollKeyOwner(viewportRef, e.target, next) !== viewportRef) return

    const scrollAmount = viewportRef.clientHeight * 0.8
    const lineAmount = 40

    switch (next) {
      case "page-down":
        e.preventDefault()
        viewportRef.scrollBy({ top: scrollAmount, behavior: "smooth" })
        break
      case "page-up":
        e.preventDefault()
        viewportRef.scrollBy({ top: -scrollAmount, behavior: "smooth" })
        break
      case "home":
        e.preventDefault()
        viewportRef.scrollTo({ top: 0, behavior: "smooth" })
        break
      case "end":
        e.preventDefault()
        viewportRef.scrollTo({ top: viewportRef.scrollHeight, behavior: "smooth" })
        break
      case "up":
        e.preventDefault()
        viewportRef.scrollBy({ top: -lineAmount, behavior: "smooth" })
        break
      case "down":
        e.preventDefault()
        viewportRef.scrollBy({ top: lineAmount, behavior: "smooth" })
        break
    }
  }

  return (
    <div
      ref={rootRef}
      class={`scroll-view ${local.class || ""}`}
      style={local.style}
      onPointerEnter={() => setState("isHovered", true)}
      onPointerLeave={() => setState("isHovered", false)}
      {...rest}
    >
      {/* Viewport */}
      <div
        ref={viewportRef}
        class="scroll-view__viewport"
        data-scrollable
        onScroll={(e) => {
          // Finish the native offset listeners before measuring and painting the
          // overlay. Updating its style between listeners forces another layout.
          if (thumbFrame === undefined) thumbFrame = requestAnimationFrame(() => {
            thumbFrame = undefined
            updateThumb()
          })
          markScrolling()
          const handler = events.onScroll
          if (typeof handler === "function") handler(e)
          if (Array.isArray(handler)) handler[0](handler[1], e)
        }}
        onTouchStart={events.onTouchStart as any}
        onTouchMove={events.onTouchMove as any}
        onTouchEnd={events.onTouchEnd as any}
        onTouchCancel={events.onTouchCancel as any}
        onPointerDown={events.onPointerDown as any}
        onClick={events.onClick as any}
        tabIndex={0}
        role="region"
        aria-label={i18n.t("ui.scrollView.ariaLabel")}
        onKeyDown={(e) => {
          onKeyDown(e)
          const handler = events.onKeyDown
          if (typeof handler === "function") handler(e)
          if (Array.isArray(handler)) handler[0](handler[1], e)
        }}
      >
        {local.children}
      </div>

      {/* Thumb Overlay */}
      <Show when={showThumb()}>
        <div
          ref={thumbRef}
          onPointerDown={onThumbPointerDown}
          class="scroll-view__thumb"
          data-visible={thumbVisible()}
          data-dragging={isDragging()}
          style={{
            height: `${thumbHeight()}px`,
            transform: `translateY(${thumbTop()}px)`,
            "z-index": 100, // ensure it displays over content
          }}
        />
      </Show>
    </div>
  )
}
