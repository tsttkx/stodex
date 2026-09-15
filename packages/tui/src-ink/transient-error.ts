import type { AppStateStore } from "./state"

// A new interaction invalidates callbacks from the previous view or request.
// This does not change errors stored in the conversation transcript.
const scopes = new WeakMap<AppStateStore, { owner?: object }>()
const views = new WeakMap<AppStateStore, string>()

export function setTransientErrorView(store: AppStateStore, sessionID?: string) {
  views.delete(store)
  if (sessionID) views.set(store, sessionID)
  clearTransientError(store)
}

export function isTransientErrorSession(store: AppStateStore, sessionID: string) {
  return sessionID === (views.get(store) ?? store.getState().sessionID)
}

export function clearTransientError(store: AppStateStore) {
  scopes.set(store, {})
  store.setState((state) => (state.error === undefined ? state : { ...state, error: undefined }))
}

export function captureTransientError(store: AppStateStore) {
  const scope = scopes.get(store) ?? {}
  scopes.set(store, scope)
  const owner = {}
  let active = true
  const isCurrent = () => active && scopes.get(store) === scope
  return {
    isCurrent,
    cancel: () => {
      active = false
    },
    set: (error: unknown, prefix = "") => {
      if (!isCurrent()) return
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
            ? error.message
            : String(error)
      scope.owner = owner
      store.setState((state) => ({ ...state, error: prefix + message }))
    },
    clear: () => {
      // A recovered background read must not clear a newer, unrelated failure.
      if (!isCurrent() || scope.owner !== owner) return
      scope.owner = undefined
      store.setState((state) => (state.error === undefined ? state : { ...state, error: undefined }))
    },
  }
}
