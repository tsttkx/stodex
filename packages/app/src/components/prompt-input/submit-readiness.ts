import { createEffect, createSignal, onCleanup, untrack } from "solid-js"

export function createPromptSubmitReadiness(input: {
  pending: () => boolean
  blocked: () => boolean
  onBlocked: () => void
}) {
  const [pending, setPending] = createSignal<{ current: () => boolean; run: () => void }>()
  const clear = () => setPending(undefined)
  onCleanup(clear)

  createEffect(() => {
    const action = pending()
    if (!action) return
    if (!action.current()) return clear()
    if (input.blocked()) {
      clear()
      untrack(input.onBlocked)
      return
    }
    if (input.pending()) return
    // Directory command registrations finish in the same reactive update as
    // readiness. Replay only after they mount, while retaining the draft owner.
    queueMicrotask(() => {
      if (pending() !== action) return
      if (!action.current()) return clear()
      if (input.blocked()) {
        clear()
        input.onBlocked()
        return
      }
      if (input.pending()) return
      clear()
      action.run()
    })
  })

  return { pending: () => !!pending(), clear, defer: setPending }
}
