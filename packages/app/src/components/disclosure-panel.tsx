import { createEffect, createSignal, onCleanup, Show, type ParentProps } from "solid-js"
import "./disclosure-panel.css"

export function DisclosurePanel(props: ParentProps<{ open: boolean; id?: string }>) {
  const [present, setPresent] = createSignal(props.open)
  let panel!: HTMLDivElement
  createEffect(() => {
    if (props.open) return setPresent(true)
    if (props.id && panel?.contains(document.activeElement))
      document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(props.id)}"]`)?.focus({ preventScroll: true })
    if (!present() || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setPresent(false)
    // A hidden ancestor can cancel transitionend. Still release expensive file diffs.
    const timer = window.setTimeout(() => setPresent(false), 220)
    onCleanup(() => window.clearTimeout(timer))
  })
  return (
    <div ref={panel} id={props.id} data-component="disclosure-panel" data-expanded={props.open}
      aria-hidden={!props.open} inert={!props.open}
      onTransitionEnd={event => {
        // An opening transitionend may already be queued when the user clicks again.
        if (event.target === panel && event.propertyName === "grid-template-rows" && !props.open &&
          panel.getBoundingClientRect().height < 0.5) setPresent(false)
      }}>
      <div data-slot="disclosure-clip"><Show when={props.open || present()}>{props.children}</Show></div>
    </div>
  )
}
