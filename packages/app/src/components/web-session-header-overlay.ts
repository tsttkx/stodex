import { onCleanup } from "solid-js"

// The details card is portaled from the session, so coordinate by its visible header.
const overlays = new WeakMap<Element, () => void>()

export function dismissSessionHeaderOverlay(anchor: HTMLElement | undefined) {
  const header = anchor?.closest(".web-session-header")
  if (!header) return
  const close = overlays.get(header)
  overlays.delete(header)
  close?.()
}

export function createSessionHeaderOverlay(anchor: () => HTMLElement | undefined, onChange: (open: boolean) => void) {
  let owner: Element | undefined
  const close = () => onChange(false)
  onCleanup(() => {
    if (owner && overlays.get(owner) === close) overlays.delete(owner)
  })
  return (open: boolean) => {
    const header = anchor()?.closest(".web-session-header")
    if (header && open) {
      if (overlays.get(header) !== close) dismissSessionHeaderOverlay(anchor())
      overlays.set(header, close)
      owner = header
    }
    if (header && !open && overlays.get(header) === close) overlays.delete(header)
    onChange(open)
  }
}
