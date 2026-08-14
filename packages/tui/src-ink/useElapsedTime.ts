import { useCallback, useSyncExternalStore } from "react"

export function useElapsedTime(
  startTime: number,
  isRunning: boolean,
  ms = 1000,
  pausedMs = 0,
  endTime?: number,
) {
  const get = () => formatDuration(Math.max(0, (endTime ?? Date.now()) - startTime - pausedMs))
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!isRunning) return () => {}
      const interval = setInterval(notify, ms)
      return () => clearInterval(interval)
    },
    [isRunning, ms],
  )
  return useSyncExternalStore(subscribe, get, get)
}

function formatDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
