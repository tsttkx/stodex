import { useCallback, useEffect, useRef, useState } from "react"
import type { LocalShellTask } from "./types"

/** Data transport for Claude's task registry. Output is fetched only by the open detail. */
export function useBackgroundShells(
  sessionID: string | undefined,
  list: (sessionID: string, signal?: AbortSignal) => Promise<LocalShellTask[]>,
  stop: (task: LocalShellTask) => Promise<LocalShellTask>,
  captureError: () => { set: (error: unknown) => void; clear: () => void },
) {
  const [state, setState] = useState<{ sessionID?: string; tasks: LocalShellTask[] }>({ tasks: [] })
  const snapshot = useRef(state)
  const revision = useRef(0)
  const lastError = useRef<ReturnType<typeof captureError> | undefined>(undefined)
  const stopErrors = useRef(new Map<string, ReturnType<typeof captureError>>())
  useEffect(() => {
    if (!sessionID) return
    const controller = new AbortController()
    let pending = false
    const refresh = () => {
      if (pending) return
      pending = true
      const version = revision.current
      const failure = captureError()
      void list(sessionID, controller.signal).then((tasks) => {
        if (controller.signal.aborted || version !== revision.current) return
        lastError.current?.clear()
        if (snapshot.current.sessionID === sessionID && JSON.stringify(snapshot.current.tasks) === JSON.stringify(tasks)) return
        snapshot.current = { sessionID, tasks }
        setState(snapshot.current)
      }).catch((error) => {
        if (controller.signal.aborted || version !== revision.current) return
        failure.set(error)
        lastError.current = failure
      }).finally(() => { pending = false })
    }
    refresh()
    const timer = setInterval(refresh, 1000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [sessionID, list, captureError])
  const stopShell = useCallback((task: LocalShellTask) => {
    const failure = captureError()
    const previous = stopErrors.current.get(task.id)
    stopErrors.current.set(task.id, failure)
    revision.current++
    void stop(task).then((updated) => {
      previous?.clear()
      if (stopErrors.current.get(task.id) === failure) stopErrors.current.delete(task.id)
      revision.current++
      if (snapshot.current.sessionID !== task.sessionID) return
      snapshot.current = { ...snapshot.current, tasks: snapshot.current.tasks.map((item) => item.id === task.id ? updated : item) }
      setState(snapshot.current)
    }).catch((error) => {
      if (stopErrors.current.get(task.id) !== failure) return
      failure.set(error)
    })
  }, [stop, captureError])
  return { shells: state.sessionID === sessionID ? state.tasks : [], stopShell }
}
