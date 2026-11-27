import { Popover } from "@kobalte/core/popover"
import { onCleanup, type ParentProps } from "solid-js"
import { useLanguage } from "@/context/language"
import { createSessionHeaderOverlay } from "./web-session-header-overlay"

export function WebSessionDetailsPopover(
  props: ParentProps<{
    open: boolean
    onOpenChange: (open: boolean) => void
    draft?: boolean
    triggerRef?: (button: HTMLButtonElement) => void
  }>,
) {
  const language = useLanguage()
  let trigger: HTMLButtonElement | undefined
  let keyboard = false
  let restoreFocus: { active: Element | null } | undefined
  const conversation = () => {
    const owner = trigger?.closest<HTMLElement>('[data-component="session-conversation"]')
    if (owner) return owner.getClientRects().length ? owner : undefined
    return Array.from(document.querySelectorAll<HTMLElement>('[data-component="session-conversation"]')).find(
      (element) => element.getClientRects().length > 0,
    )
  }
  const change = createSessionHeaderOverlay(
    () => trigger,
    (open) => props.onOpenChange(open),
  )
  return (
    <Popover
      open={props.open}
      onOpenChange={change}
      placement="bottom-end"
      gutter={8}
      flip={false}
      anchorRef={() => props.open ? conversation() ?? trigger : trigger}
      getAnchorRect={(element) => {
        if (!props.open || !element) return
        const rect = element.getBoundingClientRect()
        const bar = trigger?.closest("header")?.getBoundingClientRect()
        return {
          x: rect.right - 8,
          y: bar?.bottom ?? (element.matches(".web-session-header") ? rect.bottom : rect.top),
        }
      }}
    >
      <Popover.Trigger
        ref={(button: HTMLButtonElement) => {
          trigger = button
          props.triggerRef?.(button)
        }}
        onPointerDown={() => {
          keyboard = false
        }}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") keyboard = true
        }}
        class="web-header-button web-session-card-toggle"
        data-action={props.draft ? undefined : "subagents-menu"}
        aria-label={language.t("web.sessionCard.title")}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15"
          stroke-linecap="round" aria-hidden="true" data-header-icon="details">
          <circle cx="3.5" cy="4.5" r="1.8" /><circle cx="3.5" cy="11.5" r="1.8" />
          <path d="M8 4.5h6M8 11.5h4" />
        </svg>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={(popup: HTMLElement) => {
            const column = conversation()
            const timeline = column?.querySelector('[data-component="session-timeline"]')
            if (!column || !timeline) return
            const viewport = timeline.querySelector(".scroll-view__viewport") ?? timeline
            let frame = 0
            let width = column.clientWidth
            let scrollIntent = 0
            let userScrolled = false
            const intent = () => {
              scrollIntent = performance.now() + 700
            }
            const keyIntent = (event: Event) => {
              if (
                event instanceof KeyboardEvent &&
                ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
              )
                intent()
            }
            const measure = () => {
              frame = 0
              if (!props.open || !popup.isConnected || !popup.offsetWidth) return
              const moved = width !== column.clientWidth || userScrolled
              width = column.clientWidth
              userScrolled = false
              // Opening is intentional, even over text. Background history hydration
              // can scroll the chat without the reader moving it.
              if (!moved) return
              const bounds = column.getBoundingClientRect()
              // Measure the resting bounds, not the scale/translate of the entrance animation.
              const right = bounds.right - 8
              const top = (trigger?.closest("header")?.getBoundingClientRect().bottom ?? bounds.top) + 8
              const visible = viewport.getBoundingClientRect()
              const box = {
                left: Math.max(visible.left, right - popup.offsetWidth),
                right: Math.min(visible.right, right),
                top: Math.max(visible.top, top),
                bottom: Math.min(visible.bottom, top + popup.offsetHeight),
              }
              if (box.left < box.right && box.top < box.bottom && coversTimelineText(timeline, box))
                props.onOpenChange(false)
            }
            const schedule = () => {
              if (!frame) frame = requestAnimationFrame(measure)
            }
            const sizes = new ResizeObserver(schedule)
            sizes.observe(column)
            const scroll = () => {
              if (performance.now() >= scrollIntent) return
              intent()
              userScrolled = true
              schedule()
            }
            const events = new AbortController()
            const options = { capture: true, passive: true, signal: events.signal }
            for (const name of ["wheel", "touchmove", "pointerdown"]) viewport.addEventListener(name, intent, options)
            viewport.addEventListener("keydown", keyIntent, options)
            viewport.addEventListener("scroll", scroll, options)
            onCleanup(() => {
              sizes.disconnect()
              events.abort()
              cancelAnimationFrame(frame)
            })
          }}
          class="web-subagents-popover web-session-card-popup"
          aria-label={language.t("web.sessionCard.title")}
          onOpenAutoFocus={(event) => {
            restoreFocus = undefined
            if (!keyboard) event.preventDefault()
          }}
          onEscapeKeyDown={() => {
            restoreFocus = { active: document.activeElement }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (
              restoreFocus &&
              !props.open &&
              (document.activeElement === restoreFocus.active || document.activeElement === document.body)
            )
              trigger?.focus({ preventScroll: true })
          }}
          onInteractOutside={(event) => event.preventDefault()}
        >
          {props.children}
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}

function coversTimelineText(timeline: Element, box: Pick<DOMRect, "left" | "right" | "top" | "bottom">) {
  const overlaps = (rect: DOMRect) =>
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left < box.right &&
    rect.right > box.left &&
    rect.top < box.bottom &&
    rect.bottom > box.top
  const range = document.createRange()
  for (const row of timeline.querySelectorAll("[data-timeline-row]")) {
    if (!overlaps(row.getBoundingClientRect())) continue
    const nodes = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node instanceof Element) {
          if (node.matches('[hidden], [aria-hidden="true"], .sr-only')) return NodeFilter.FILTER_REJECT
          const bounds = node.getBoundingClientRect()
          if (bounds.width && bounds.height && !overlaps(bounds)) return NodeFilter.FILTER_REJECT
          if (getComputedStyle(node).opacity === "0") return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_SKIP
        }
        return node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      },
    })
    while (nodes.nextNode()) {
      range.selectNodeContents(nodes.currentNode)
      if (Array.from(range.getClientRects()).some(overlaps)) return true
    }
  }
  return false
}
