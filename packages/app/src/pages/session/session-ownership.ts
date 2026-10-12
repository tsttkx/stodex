import { createComputed, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"

export function createSessionOwnership(sessionKey: () => string) {
  let current = sessionKey()
  const [state, setState] = createStore({ generation: 0 })
  const transition = () => {
    const next = sessionKey()
    if (next === current) return
    current = next
    setState("generation", (value) => value + 1)
  }
  createComputed(transition)
  // Dialogs live in an independent root: disposal must notify their owner guards.
  onCleanup(() => setState("generation", (value) => value + 1))

  return {
    key: () => {
      transition()
      return `${state.generation}:${current}`
    },
    capture() {
      transition()
      const captured = state.generation
      return {
        key: `${captured}:${current}`,
        current: () => {
          transition()
          return state.generation === captured
        },
        run<T>(action: () => T) {
          transition()
          if (state.generation !== captured) return
          return action()
        },
      }
    },
  }
}
