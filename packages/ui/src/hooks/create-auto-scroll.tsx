import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createEventListener } from "@solid-primitives/event-listener"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { scrollWheelOwner } from "../components/scroll-view"

export interface AutoScrollOptions {
  working: () => boolean
  onUserInteracted?: () => void
  overflowAnchor?: "none" | "auto" | "dynamic"
  bottomThreshold?: number
  scrollRange?: (viewport: HTMLElement) => number | undefined
}

export function createAutoScroll(options: AutoScrollOptions) {
  let settling = false
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let autoTimer: ReturnType<typeof setTimeout> | undefined
  let auto: { top: number; time: number } | undefined
  let pausedOffset: number | undefined

  const threshold = () => options.bottomThreshold ?? 10

  const [store, setStore] = createStore({
    contentRef: undefined as HTMLElement | undefined,
    scrollRef: undefined as HTMLElement | undefined,
    userScrolled: false,
  })

  const active = () => options.working() || settling

  const range = (el: HTMLElement) => options.scrollRange?.(el) ?? Math.max(0, el.scrollHeight - el.clientHeight)
  const distanceFromBottom = (el: HTMLElement) => range(el) - el.scrollTop
  const canScroll = (el: HTMLElement) => range(el) > 1

  // Browsers can dispatch scroll events asynchronously. If new content arrives
  // between us calling `scrollTo()` and the subsequent `scroll` event firing,
  // the handler can see a non-zero `distanceFromBottom` and incorrectly assume
  // the user scrolled.
  const markAuto = (el: HTMLElement) => {
    auto = {
      top: range(el),
      time: Date.now(),
    }

    if (autoTimer) clearTimeout(autoTimer)
    autoTimer = setTimeout(() => {
      auto = undefined
      autoTimer = undefined
    }, 1500)
  }

  const isAuto = (top: number) => {
    const a = auto
    if (!a) return false

    if (Date.now() - a.time > 1500) {
      auto = undefined
      return false
    }

    return Math.abs(top - a.top) < 2
  }

  const scrollToBottomNow = (behavior: ScrollBehavior) => {
    const el = store.scrollRef
    if (!el) return
    markAuto(el)
    if (behavior === "smooth") {
      el.scrollTo({ top: el.scrollHeight, behavior })
      return
    }

    // `scrollTop` assignment bypasses any CSS `scroll-behavior: smooth`.
    el.scrollTop = el.scrollHeight
  }

  const scrollToBottom = (force: boolean) => {
    if (!force && !active()) return

    if (force) pausedOffset = undefined
    if (force && store.userScrolled) setStore("userScrolled", false)

    const el = store.scrollRef
    if (!el) return

    if (!force && store.userScrolled) return

    const distance = distanceFromBottom(el)
    if (distance < 2) {
      markAuto(el)
      return
    }

    // For auto-following content we prefer immediate updates to avoid
    // visible "catch up" animations while content is still settling.
    scrollToBottomNow("auto")
  }

  const stop = (force = false) => {
    const el = store.scrollRef
    if (!el) return
    if (force) pausedOffset = el.scrollTop
    // Once paused, later wheel events have nothing to update. Scroll and resize
    // already clear this state when the viewport no longer overflows.
    if (store.userScrolled) return
    if (!canScroll(el) && pausedOffset === undefined) {
      return
    }

    setStore("userScrolled", true)
    options.onUserInteracted?.()
  }

  const handleWheel = (e: WheelEvent) => {
    if (e.ctrlKey || !e.deltaY) return
    const el = store.scrollRef
    if (el && scrollWheelOwner(el, e.target, e.deltaY) !== el) return
    if (e.deltaY >= 0) {
      if (e.deltaY > 0 && el && pausedOffset !== undefined && distanceFromBottom(el) < threshold()) {
        pausedOffset = undefined
        if (store.userScrolled) setStore("userScrolled", false)
      }
      return
    }
    stop()
  }

  const handleScroll = (position?: number | Event) => {
    const el = store.scrollRef
    if (!el) return

    const max = range(el)
    if (max <= 1) {
      if (store.userScrolled && pausedOffset === undefined) setStore("userScrolled", false)
      return
    }

    // Starting a history request may already have invalidated layout in this
    // event. Reuse the offset the viewport sampled before it notified listeners.
    const top = typeof position === "number" ? position : el.scrollTop
    if (pausedOffset !== undefined) {
      const previous = pausedOffset
      pausedOffset = top
      // A browser focus scroll can arrive after a detail click. Only movement back down resumes following.
      if (top <= previous + 1) return
      pausedOffset = undefined
    }

    if (max - top < threshold()) {
      if (store.userScrolled) setStore("userScrolled", false)
      return
    }

    // Ignore scroll events triggered by our own scrollToBottom calls.
    if (!store.userScrolled && isAuto(top)) {
      scrollToBottom(false)
      return
    }

    stop()
  }

  const handleInteraction = () => {
    if (!active()) return
    const selection = window.getSelection()
    if (selection && selection.toString().length > 0) {
      stop()
    }
  }

  const updateOverflowAnchor = (el: HTMLElement) => {
    const mode = options.overflowAnchor ?? "dynamic"

    if (mode === "none") {
      el.style.overflowAnchor = "none"
      return
    }

    if (mode === "auto") {
      el.style.overflowAnchor = "auto"
      return
    }

    el.style.overflowAnchor = store.userScrolled ? "auto" : "none"
  }

  createResizeObserver(
    () => store.contentRef,
    () => {
      const el = store.scrollRef
      if (el && !canScroll(el)) {
        // A clicked detail can grow past the viewport on a later resize frame.
        if (store.userScrolled && pausedOffset === undefined) setStore("userScrolled", false)
        return
      }
      if (!active()) return
      if (store.userScrolled) return
      // ResizeObserver fires after layout, before paint.
      // Keep the bottom locked in the same frame to avoid visible
      // "jump up then catch up" artifacts while streaming content.
      scrollToBottom(false)
    },
  )

  createEffect(
    on(options.working, (working: boolean) => {
      settling = false
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = undefined

      if (working) {
        if (!store.userScrolled) scrollToBottom(true)
        return
      }

      settling = true
      settleTimer = setTimeout(() => {
        settling = false
      }, 300)
    }),
  )

  createEffect(() => {
    // Track `userScrolled` even before `scrollRef` is attached, so we can
    // update overflow anchoring once the element exists.
    store.userScrolled
    const el = store.scrollRef
    if (!el) return
    updateOverflowAnchor(el)
  })

  createEventListener(() => store.scrollRef, "wheel", handleWheel, { passive: true })

  onCleanup(() => {
    if (settleTimer) clearTimeout(settleTimer)
    if (autoTimer) clearTimeout(autoTimer)
  })

  return {
    scrollRef: (el: HTMLElement | undefined, paused?: boolean) => {
      if (paused === undefined) return setStore("scrollRef", el)
      // A newly attached transcript owns its follow state. Resetting it must not
      // send a bottom scroll to the outgoing transcript or its cached location.
      auto = undefined
      pausedOffset = paused ? el?.scrollTop : undefined
      setStore({ scrollRef: el, userScrolled: paused })
    },
    contentRef: (el: HTMLElement | undefined) => setStore("contentRef", el),
    handleScroll,
    handleInteraction,
    pause: stop,
    resume: () => {
      if (store.userScrolled) setStore("userScrolled", false)
      scrollToBottom(true)
    },
    scrollToBottom: () => scrollToBottom(false),
    forceScrollToBottom: () => scrollToBottom(true),
    userScrolled: () => store.userScrolled,
  }
}
