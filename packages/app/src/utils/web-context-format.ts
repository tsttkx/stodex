// Same compact number formatting as the CLI ContextVisualization.
export function formatContextTokens(count: number) {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
    minimumFractionDigits: count >= 1000 ? 1 : 0,
  })
    .format(count)
    .toLowerCase()
    .replace(".0", "")
}

export function groupContextSources<T extends { source: string; tokens: number }>(items: readonly T[]) {
  const groups = new Map<string, T[]>()
  items.forEach((item) => groups.set(item.source, [...(groups.get(item.source) ?? []), item]))
  return [...new Set(["Project", "User", "Managed", "Plugin", "Custom", "Built-in", ...groups.keys()])]
    .filter((source) => groups.has(source))
    .map((source) => ({ source, items: groups.get(source)!.toSorted((left, right) => right.tokens - left.tokens) }))
}
