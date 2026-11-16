import type { UsageBucket } from "./web-stats"

export function usageTrend(hours: Map<number, UsageBucket>, period: { start: string; end: string }) {
  const start = new Date(period.start + "T00:00:00")
  const end = new Date(period.end + "T00:00:00")
  const hourly = period.start === period.end
  const monthly = +end - +start > 366 * 86_400_000
  const buckets = new Map<number, UsageBucket>()
  const stop = new Date(end)
  stop.setDate(stop.getDate() + 1)
  const cursor = new Date(start)
  if (monthly) cursor.setDate(1)
  while (cursor < stop) {
    buckets.set(+cursor, { input: 0, output: 0, write: 0, read: 0, priced: 0, cost: 0 })
    if (hourly) cursor.setTime(+cursor + 3_600_000)
    else if (monthly) cursor.setMonth(cursor.getMonth() + 1)
    else cursor.setDate(cursor.getDate() + 1)
  }
  for (const [hour, usage] of hours) {
    if (hour < +start || hour >= +stop) continue
    const date = new Date(hour)
    if (!hourly) date.setHours(0, 0, 0, 0)
    if (monthly) date.setDate(1)
    const bucket = buckets.get(+date)
    if (!bucket) continue
    bucket.input += usage.input
    bucket.output += usage.output
    bucket.read += usage.read
    bucket.write += usage.write
    bucket.cost += usage.cost
    bucket.priced += usage.priced
  }
  return {
    hourly,
    monthly,
    points: [...buckets].map(([time, usage]) => {
      const input = usage.input + usage.read + usage.write
      return { ...usage, time, hit: input ? usage.read / input : undefined }
    }),
  }
}
