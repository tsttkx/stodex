import { Text } from "@anthropic/ink"
import React from "react"

type Props = {
  elapsedTimeSeconds?: number
  timeoutMs?: number
}

export function ShellTimeDisplay({ elapsedTimeSeconds, timeoutMs }: Props): React.ReactNode {
  if (elapsedTimeSeconds === undefined && !timeoutMs) return null
  const timeout = timeoutMs ? formatDuration(timeoutMs, { hideTrailingZeros: true }) : undefined
  if (elapsedTimeSeconds === undefined) return <Text dimColor>{`(timeout ${timeout})`}</Text>
  const elapsed = formatDuration(elapsedTimeSeconds * 1000)
  if (timeout) return <Text dimColor>{`(${elapsed} · timeout ${timeout})`}</Text>
  return <Text dimColor>{`(${elapsed})`}</Text>
}

function formatDuration(ms: number, options?: { hideTrailingZeros?: boolean }) {
  if (ms < 60_000) {
    if (ms === 0) return "0s"
    if (ms < 1) return `${(ms / 1000).toFixed(1)}s`
    return `${Math.floor(ms / 1000)}s`
  }

  let days = Math.floor(ms / 86_400_000)
  let hours = Math.floor((ms % 86_400_000) / 3_600_000)
  let minutes = Math.floor((ms % 3_600_000) / 60_000)
  let seconds = Math.round((ms % 60_000) / 1000)
  if (seconds === 60) {
    seconds = 0
    minutes++
  }
  if (minutes === 60) {
    minutes = 0
    hours++
  }
  if (hours === 24) {
    hours = 0
    days++
  }

  if (days > 0) {
    if (options?.hideTrailingZeros && hours === 0 && minutes === 0) return `${days}d`
    if (options?.hideTrailingZeros && minutes === 0) return `${days}d ${hours}h`
    return `${days}d ${hours}h ${minutes}m`
  }
  if (hours > 0) {
    if (options?.hideTrailingZeros && minutes === 0 && seconds === 0) return `${hours}h`
    if (options?.hideTrailingZeros && seconds === 0) return `${hours}h ${minutes}m`
    return `${hours}h ${minutes}m ${seconds}s`
  }
  if (options?.hideTrailingZeros && seconds === 0) return `${minutes}m`
  return `${minutes}m ${seconds}s`
}
