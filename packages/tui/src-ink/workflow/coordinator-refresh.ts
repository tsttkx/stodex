/** Coalesce event bursts; history loads must not block fresh active-run snapshots. */
export function createCoordinatorRefresh(refresh: (sessionID: string, history?: "include") => Promise<void>) {
  const requests = new Map<string, { promise: Promise<void>; pending: boolean; history?: "include" }>()
  return (sessionID: string, history?: "include") => {
    const key = `${sessionID}\0${history ?? "active"}`
    const active = requests.get(key)
    if (active) {
      active.pending = true
      if (history) active.history = history
      return active.promise
    }
    const state = { promise: Promise.resolve(), pending: true, history }
    requests.set(key, state)
    state.promise = (async () => {
      try {
        while (state.pending) {
          state.pending = false
          const nextHistory = state.history
          state.history = undefined
          await refresh(sessionID, nextHistory)
        }
      } finally {
        requests.delete(key)
      }
    })()
    return state.promise
  }
}
