import type { AgentProgress } from "../progress/store"

/** Tool wall time is a subset of run time; parallel calls must not be added twice. */
export function agentTiming(timing: AgentProgress["timing"], now: number) {
  if (!timing) return undefined
  const end = timing.finishedAt ?? now
  const intervals = timing.tools
    .filter((tool) => Number.isFinite(tool.start) && (tool.end === undefined || Number.isFinite(tool.end)))
    .map((tool) => ({
      start: Math.max(tool.start, timing.startedAt ?? tool.start),
      end: Math.min(tool.end ?? end, end),
    }))
    .filter((tool) => tool.end > tool.start)
    .sort((a, b) => a.start - b.start)
  const merged = intervals.reduce<Array<{ start: number; end: number }>>((result, interval) => {
    const previous = result.at(-1)
    if (previous && interval.start <= previous.end) {
      previous.end = Math.max(previous.end, interval.end)
      return result
    }
    result.push({ ...interval })
    return result
  }, [])
  return {
    startup: timing.createdAt === undefined ? undefined : Math.max(0, (timing.startedAt ?? end) - timing.createdAt),
    run: timing.startedAt === undefined ? undefined : Math.max(0, end - timing.startedAt),
    tools: merged.reduce((total, interval) => total + interval.end - interval.start, 0),
  }
}
