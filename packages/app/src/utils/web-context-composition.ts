import type { ContextData } from "@stodex-ai/schema/context-report"

const groups = [
  { key: "system", label: "web.context.system", color: "#6860f5", names: ["System prompt", "Memory files"] },
  { key: "tools", label: "web.context.tools", color: "#10b981", names: ["System tools", "Custom agents"] },
  { key: "messages", label: "web.context.messages", color: "#f59e0b", names: ["Messages"] },
  { key: "mcp", label: "web.context.mcp", color: "#9560f5", names: ["MCP tools"] },
  { key: "skills", label: "web.context.skills", color: "#ec4899", names: ["Skills"] },
] as const

export function contextComposition(data: Pick<ContextData, "categories" | "rawMaxTokens">) {
  const loaded = data.categories.filter(
    (category) => !category.isDeferred && category.tokens > 0 && Number.isFinite(category.tokens),
  )
  const rows = groups.map((group) => ({
    key: group.key as string,
    label: group.label as `web.context.${string}`,
    color: group.color as string,
    tokens: loaded
      .filter((category) => group.names.some((name) => name === category.name))
      .reduce((sum, category) => sum + category.tokens, 0),
  }))
  const remaining = loaded
    .filter(
      (category) =>
        !["Free space", "Autocompact buffer"].includes(category.name) &&
        !groups.some((group) => group.names.some((name) => name === category.name)),
    )
    .reduce((sum, category) => sum + category.tokens, 0)
  // Historical reports can combine system prompts and tools. Preserve that
  // aggregate rather than inventing a split between the two categories.
  return [
    ...rows,
    ...(remaining ? [{ key: "other", label: "web.context.other" as const, color: "#94a3b8", tokens: remaining }] : []),
  ].map((row) => ({ ...row, width: data.rawMaxTokens > 0 ? Math.min(100, (row.tokens / data.rawMaxTokens) * 100) : 0 }))
}
