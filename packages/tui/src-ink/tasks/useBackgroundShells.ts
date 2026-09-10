import { useCallback, useEffect, useRef, useState } from "react"
import type { LocalShellTask } from "./types"

/** Data transport for Claude's task registry. Output is fetched only by the open detail. */
export function useBackgroundShells(
  sessionID: string | undefined,
  list: (sessionID: string, signal?: AbortSignal) => Promise<LocalShellTask[]>,
  stop: (task: LocalShellTask) => Promise<LocalShellTask>,
  onError: (error: unknown) => void,
) {
  const [state, setState] = useState<{ sessionID?: string; tasks: LocalShellTask[] }>({ tasks: [] })
  const snapshot = useRef(state)
  const revision = useRef(0)
  useEffect(() => {
    if (!sessionID) return
    const controller = new AbortController()
    let pending = false
    const refresh = () => {
      if (pending) return
      pending = true
      const version = revision.current
      void list(sessionID, controller.signal).then((tasks) => {
        if (controller.signal.aborted || version !== revision.current) return
        if (snapshot.current.sessionID === sessionID && JSON.stringify(snapshot.current.tasks) === JSON.stringify(tasks)) return
        snapshot.current = { sessionID, tasks }
        setState(snapshot.current)
      }).catch((error) => {
        if (!controller.signal.aborted) onError(error)
      }).finally(() => { pending = false })
    }
    refresh()
    const timer = setInterval(refresh, 1000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [sessionID, list, onError])
  const stopShell = useCallback((task: LocalShellTask) => {
    revision.current++
    void stop(task).then((updated) => {
      revision.current++
      if (snapshot.current.sessionID !== task.sessionID) return
      snapshot.current = { ...snapshot.current, tasks: snapshot.current.tasks.map((item) => item.id === task.id ? updated : item) }
      setState(snapshot.current)
    }).catch(onError)
  }, [stop, onError])
  return { shells: state.sessionID === sessionID ? state.tasks : [], stopShell }
}
