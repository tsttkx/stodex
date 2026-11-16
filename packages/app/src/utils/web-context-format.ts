const compactTokens = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})

export function formatContextTokens(count: number | null | undefined) {
  if (count == null || !Number.isFinite(count)) return "—"
  if (Math.abs(count) < 1000) return String(Math.round(count))
  // Keep b as the largest Web unit, including values that round up from m.
  if (Math.abs(count) >= 999_950_000) return `${Math.round(count / 100_000_000) / 10}b`
  return compactTokens.format(count).toLowerCase()
}

export function formatUsageTokens(count: number, locale: string) {
  // At one decimal place, 99.95m already rounds to one 亿.
  if (locale.startsWith("zh") && Number.isFinite(count) && Math.abs(count) >= 99_950_000) {
    return `${Math.round(count / 10_000_000) / 10}亿`
  }
  return formatContextTokens(count)
}

export function groupContextSources<T extends { source: string; tokens: number }>(items: readonly T[]) {
  const groups = new Map<string, T[]>()
  items.forEach((item) => groups.set(item.source, [...(groups.get(item.source) ?? []), item]))
  return [...new Set(["Project", "User", "Managed", "Plugin", "Custom", "Built-in", ...groups.keys()])]
    .filter((source) => groups.has(source))
    .map((source) => ({ source, items: groups.get(source)!.toSorted((left, right) => right.tokens - left.tokens) }))
}
