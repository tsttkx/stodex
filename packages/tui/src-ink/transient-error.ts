import type { AppStateStore, MessageBundle } from "./state"

function providerCause(value: string) {
  const cause = value.trim().replace(/^(?:error:\s*)?(?:(?:RequestExecutor\.execute|HttpTransport\.frames):\s*)?/i, "")
  return /^(?:Provider request failed with HTTP |Failed to read \S+ stream\b)/.test(cause) ? cause : undefined
}

export function footerError(value: string | undefined, messages: readonly MessageBundle[] | undefined) {
  if (!value) return
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const display = lines.findLast(line => /^error:/i.test(line)) ?? lines[0] ?? value
  const cause = providerCause(display)
  if (!cause) return display

  // Keep the notice until the current failed turn is visible in history. Older turns
  // and other requests with the same HTTP status must not mask a fresh failure.
  const latest = messages?.at(-1)?.info
  if (latest?.role === "assistant" && latest.error && "message" in latest.error.data &&
    typeof latest.error.data.message === "string" && providerCause(latest.error.data.message) === cause) return
  return display
}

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

export function clearTransientProviderError(store: AppStateStore, sessionID: string) {
  const error = store.getState().error
  if (!error || !isTransientErrorSession(store, sessionID) || !providerCause(error)) return
  const scope = scopes.get(store)
  if (scope) scope.owner = undefined
  store.setState(state => ({ ...state, error: undefined }))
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
