import type { MarketDay } from "@opencode-ai/stats-core/domain/home"

export function formatMarketDate(day: MarketDay | undefined, fallback: string) {
  if (!day) return fallback
  return formatRange(day.start, day.end)
}

export function formatMarketRange(data: MarketDay[], fallback: string) {
  const first = data[0]
  const last = data[data.length - 1]
  if (!first || !last) return fallback
  return formatRange(first.start, last.end)
}

function formatRange(start: number, end: number) {
  const format = (value: number) =>
    new Date(value)
      .toLocaleDateString("en-GB", {
        timeZone: "UTC",
        month: "short",
        day: "numeric",
        year: "numeric",
      })
      .split(" ")
  const from = format(start)
  // Buckets use an exclusive upper bound; midnight belongs to the next day.
  const to = format(end - 1)
  const first = `${from[1]?.toUpperCase()} ${from[0]} ${from[2]}`
  const last = `${to[1]?.toUpperCase()} ${to[0]} ${to[2]}`
  return first === last ? first : `${first} → ${last}`
}
