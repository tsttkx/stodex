import { useCallback, useSyncExternalStore } from "react"

export function useElapsedTime(
  startTime: number,
  isRunning: boolean,
  ms = 1000,
  pausedMs = 0,
  endTime?: number,
) {
  const get = () => {
    const start = Number.isFinite(startTime) ? startTime : Date.now()
    const end = endTime !== undefined && Number.isFinite(endTime) ? endTime : Date.now()
    const paused = Number.isFinite(pausedMs) && pausedMs >= 0 ? pausedMs : 0
    return formatDuration(Math.max(0, end - start - paused))
  }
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
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "0s"
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
