import { onCleanup } from "solid-js"

export function createCopyFeedback() {
  const pending = new Map<Element, { timer?: ReturnType<typeof setTimeout> }>()
  let disposed = false
  onCleanup(() => {
    disposed = true
    pending.forEach((state, button) => {
      clearTimeout(state.timer)
      button.removeAttribute("data-copied")
    })
    pending.clear()
  })

  return async (button: Element, text: string | null) => {
    if (!text || !navigator.clipboard || disposed) return
    clearTimeout(pending.get(button)?.timer)
    button.removeAttribute("data-copied")
    const state: { timer?: ReturnType<typeof setTimeout> } = {}
    pending.set(button, state)
    const copied = await navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    )
    if (disposed || pending.get(button) !== state) return
    if (!copied) {
      pending.delete(button)
      return
    }
    button.setAttribute("data-copied", "")
    state.timer = setTimeout(() => {
      button.removeAttribute("data-copied")
      pending.delete(button)
    }, 1500)
  }
}
